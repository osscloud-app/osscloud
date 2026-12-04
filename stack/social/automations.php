<?php

// Posts made by the workspace's automations, as the Automations member of
// the company's TryPost workspace, whose posts need approval: a scheduled
// post is stored waiting for approval in its slot. Called by n8n inside the
// workspace with X-Oss-Automations-Key; Caddy doesn't serve it.
//
//   GET  ?action=check       -> {ok, member, workspace}
//   GET  ?action=approvers   -> {ok, emails}: the people who may approve posts
//   POST {"social_account_id", "content", "media": [{upload_token, alt}],
//         "queue_slot" | "scheduled_at", "post_group_id"?}
//        -> 201 {ok, post}, the post waiting for approval
//   POST {"action": "unapprove", "post_id"}
//        -> {ok, post}, a scheduled post back to waiting for approval
//   POST {"action": "appearance", "email", "theme": "light"|"dark"|"system"}
//        -> {ok, applied}: that person's theme; applied is false when no
//        account has the email. Needs no Automations member.
//
// Every other call checks that the member still needs approval. A post that isn't
// waiting for approval afterwards is turned into a draft and the call fails.

declare(strict_types=1);

use App\Actions\Post\CreatePosts;
use App\Actions\Post\HostInlineMedia;
use App\Actions\Post\UpdatePost;
use App\Enums\Post\CreatedVia;
use App\Enums\Post\ScheduleMode;
use App\Enums\Post\Status;
use App\Enums\User\Theme;
use App\Http\Resources\Api\PostResource;
use App\Models\Post;
use App\Models\SocialAccount;
use App\Models\User;
use App\Models\Workspace;
use App\Support\PostCompositionValidator;
use App\Support\Requests\Post\PostRequestRules;
use Illuminate\Contracts\Http\Kernel;
use Illuminate\Http\JsonResponse;
use Illuminate\Http\Request;
use Illuminate\Support\Arr;
use Illuminate\Support\Facades\Auth;
use Illuminate\Support\Facades\Validator;
use Illuminate\Support\Str;
use Illuminate\Validation\ValidationException;

require __DIR__.'/../vendor/autoload.php';
$app = require __DIR__.'/../bootstrap/app.php';

$request = Request::capture();
$app->instance('request', $request);
$app->make(Kernel::class)->bootstrap();

$send = static function (int $status, array $body): never {
    (new JsonResponse($body, $status, ['Cache-Control' => 'no-store']))->send();
    exit;
};

$key = (string) getenv('OSS_AUTOMATIONS_KEY');
if ($key === '' || ! hash_equals($key, (string) $request->header('X-Oss-Automations-Key'))) {
    $send(403, ['ok' => false, 'error' => 'forbidden']);
}

if ($request->isMethod('POST') && $request->json('action') === 'appearance') {
    if (! enum_exists(Theme::class)) {
        $send(500, ['ok' => false, 'error' => 'trypost_changed', 'message' => 'TryPost changed: '.Theme::class.' is missing. Update stack/social/automations.php.']);
    }
    $who = Str::lower(trim((string) $request->json('email', '')));
    $theme = Theme::tryFrom((string) $request->json('theme', ''));
    if ($who === '' || $theme === null) {
        $send(422, ['ok' => false, 'error' => 'invalid', 'message' => 'Needs an email and a theme (light, dark or system).']);
    }
    $user = User::query()->whereRaw('lower(email) = ?', [$who])->first();
    if ($user === null) {
        $send(200, ['ok' => true, 'applied' => false]);
    }
    $user->forceFill(['theme' => $theme])->save();
    $send(200, ['ok' => true, 'applied' => true]);
}

// TryPost's own classes this file uses; a missing one means TryPost changed.
$needed = [
    [CreatePosts::class, 'execute'], [UpdatePost::class, 'execute'], [HostInlineMedia::class, 'forPost'],
    [PostRequestRules::class, 'store'], [PostRequestRules::class, 'update'], [PostRequestRules::class, 'selectedAccounts'],
    [PostCompositionValidator::class, 'forSinglePost'], [Post::class, 'allowedMediaTypesFor'],
    [User::class, 'requiresApprovalIn'], [Workspace::class, 'approvers'],
];
foreach ($needed as [$class, $method]) {
    if (! method_exists($class, $method)) {
        $send(500, ['ok' => false, 'error' => 'trypost_changed', 'message' => "TryPost changed: {$class}::{$method} is missing. Update stack/social/automations.php."]);
    }
}

$email = Str::lower(trim((string) getenv('OSS_AUTOMATIONS_EMAIL')));
$bot = $email === '' ? null : User::query()->whereRaw('lower(email) = ?', [$email])->first();
$workspace = $bot?->workspaces()->orderBy('workspaces.created_at')->first();
if ($bot === null || $workspace === null) {
    $send(409, ['ok' => false, 'error' => 'no_member', 'message' => 'The Automations member is missing from Social: run scripts/setup-social.sh.']);
}
if (! $bot->requiresApprovalIn($workspace) || ! $bot->can('createPost', $workspace)) {
    $send(409, ['ok' => false, 'error' => 'not_gated', 'message' => 'The Automations member must be a member of Social whose posts need approval: run scripts/setup-social.sh.']);
}

Auth::setUser($bot);
$bot->setRelation('currentWorkspace', $workspace);
$bot->current_workspace_id = $workspace->id;

if ($request->isMethod('GET')) {
    $action = (string) $request->query('action', 'check');
    if ($action === 'approvers') {
        $emails = $workspace->approvers()->map(static fn (User $u): string => Str::lower((string) $u->email))->values()->all();
        $send(200, ['ok' => true, 'emails' => $emails]);
    }
    $send(200, ['ok' => true, 'member' => $bot->email, 'workspace' => $workspace->name]);
}
if (! $request->isMethod('POST')) {
    $send(405, ['ok' => false, 'error' => 'bad_method']);
}

$input = (array) $request->json()->all();

// A post that isn't waiting for approval becomes a draft, so it can't publish.
$held = static function (Post $post) use ($send): Post {
    $post->refresh();
    if ($post->status !== Status::PendingApproval) {
        $post->forceFill(['status' => Status::Draft])->save();
        $send(500, ['ok' => false, 'error' => 'not_pending', 'post_id' => $post->id,
            'message' => 'Social didn\'t hold the post for approval, so it was saved as a draft instead.']);
    }
    $post->load(['socialAccount', 'labels', 'user', 'approvalRequestedBy']);

    return $post;
};

try {
    if (($input['action'] ?? 'create') === 'unapprove') {
        $post = Post::query()->where('workspace_id', $workspace->id)->find((string) ($input['post_id'] ?? ''));
        if ($post === null) {
            $send(404, ['ok' => false, 'error' => 'not_found', 'message' => 'No such post.']);
        }
        if ($post->status !== Status::Scheduled || $post->scheduled_at === null || $post->scheduled_at->isPast()) {
            $send(409, ['ok' => false, 'error' => 'not_scheduled', 'message' => 'Only a scheduled post that hasn\'t gone out can go back to waiting for approval.']);
        }
        // A queued post keeps its queue slot; a post at a set time keeps that time.
        $data = ['status' => Status::Scheduled->value];
        if ($post->schedule_mode !== ScheduleMode::Queue) {
            $data['scheduled_at'] = $post->scheduled_at->toIso8601String();
        }
        $mode = $post->schedule_mode;
        Validator::make($data, PostRequestRules::update($workspace, $post, $data))->validate();
        UpdatePost::execute($workspace, $post, $data, $bot);
        $after = $held($post);
        if ($after->schedule_mode !== $mode) {
            $send(500, ['ok' => false, 'error' => 'slot_changed', 'post_id' => $after->id,
                'message' => 'Social moved the post out of its queue slot; check it in Social.']);
        }
        $send(200, ['ok' => true, 'post' => (new PostResource($after))->resolve($request)]);
    }

    $data = Arr::only($input, ['social_account_id', 'content', 'media']);
    $data['status'] = Status::Scheduled->value;
    if (filled($input['queue_slot'] ?? null)) {
        $data['queue_slot'] = (string) $input['queue_slot'];
    } elseif (filled($input['scheduled_at'] ?? null)) {
        $data['scheduled_at'] = (string) $input['scheduled_at'];
    } else {
        $send(422, ['ok' => false, 'error' => 'invalid', 'message' => 'Give queue_slot or scheduled_at.']);
    }
    $validated = Validator::make($data, PostRequestRules::store($workspace, $data), PostRequestRules::messages(), PostRequestRules::attributes())->validate();
    $platforms = PostRequestRules::selectedAccounts($workspace, $validated)
        ->map(static fn (SocialAccount $account) => $account->platform)
        ->values();
    $validated = HostInlineMedia::forPost($workspace, Post::allowedMediaTypesFor($platforms), $validated);
    $post = PostCompositionValidator::forSinglePost(static fn (): Post => CreatePosts::execute($workspace, $bot, [
        'status' => Status::Scheduled->value,
        'content' => $validated['content'] ?? '',
        'media' => $validated['media'] ?? [],
        'scheduled_at' => $validated['scheduled_at'] ?? $validated['queue_slot'] ?? null,
        'queue' => null,
        'queue_slot' => $validated['queue_slot'] ?? null,
        'label_ids' => [],
        'created_via' => CreatedVia::Api,
        'destinations' => [Arr::only($validated, ['social_account_id'])],
    ])->sole());
    $group = (string) ($input['post_group_id'] ?? '');
    if (Str::isUuid($group)) {
        $post->forceFill(['post_group_id' => $group])->saveQuietly();
    }
    $send(201, ['ok' => true, 'post' => (new PostResource($held($post)))->resolve($request)]);
} catch (ValidationException $e) {
    $send(422, ['ok' => false, 'error' => 'invalid', 'message' => collect($e->errors())->flatten()->first() ?? 'Social refused the post.', 'errors' => $e->errors()]);
} catch (Throwable $e) {
    report($e);
    $send(500, ['ok' => false, 'error' => 'failed', 'message' => 'Social couldn\'t make the post: '.Str::limit($e->getMessage(), 200)]);
}
