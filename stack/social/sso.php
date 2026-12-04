<?php

// Signs the person Authentik passed in X-Authentik-Email into TryPost and
// redirects to ?next (a path on this host), else to the page TryPost
// remembered in the visitor's session, else "/". Caddy sends GET /login here
// with X-Oss-Sso-Key; any other caller gets 403.
// No TryPost user with that email: if a pending invite for it exists, the
// user is created from the invite and lands on it; otherwise a 403 page.

declare(strict_types=1);

use App\Actions\User\CreateUser;
use App\Models\Invite;
use App\Models\User;
use Illuminate\Contracts\Http\Kernel;
use Illuminate\Cookie\CookieValuePrefix;
use Illuminate\Http\RedirectResponse;
use Illuminate\Http\Request;
use Illuminate\Http\Response;
use Illuminate\Support\Facades\Auth;
use Illuminate\Support\Str;
use Symfony\Component\HttpFoundation\Cookie;

require __DIR__.'/../vendor/autoload.php';
$app = require __DIR__.'/../bootstrap/app.php';

$request = Request::capture();
$app->instance('request', $request);
$app->make(Kernel::class)->bootstrap();

$deny = static function (string $message): never {
    (new Response(
        '<!doctype html><meta charset="utf-8"><title>Social</title>'
        .'<p style="font:16px system-ui;margin:3rem auto;max-width:32rem">'.e($message).'</p>',
        403,
        ['Content-Type' => 'text/html; charset=utf-8', 'Cache-Control' => 'no-store'],
    ))->send();
    exit;
};

$key = (string) getenv('OSS_SSO_KEY');
if ($key === '' || ! hash_equals($key, (string) $request->header('X-Oss-Sso-Key'))) {
    $deny('Forbidden.');
}

$email = Str::lower(trim((string) $request->header('X-Authentik-Email')));
if ($email === '') {
    $deny('Forbidden.');
}

$next = (string) $request->query('next', '/');
if (! preg_match('#^/(?!/)[^\\\\\s]*$#', $next)) {
    $next = '/';
}

$user = User::query()->whereRaw('lower(email) = ?', [$email])->first();

if ($user === null) {
    $invite = Invite::query()->forEmail($email)->latest()->get()
        ->first(static fn (Invite $i): bool => Invite::fromId((string) $i->id) !== null);
    if ($invite === null) {
        $deny("You don't have a Social account yet. Ask your workspace admin to invite you.");
    }
    $name = trim((string) $request->header('X-Authentik-Name')) ?: Str::before($email, '@');
    $user = CreateUser::execute([
        'name' => $name,
        'email' => $email,
        'password' => Str::random(48),
        'is_invite' => true,
    ]);
    $next = '/invites/'.$invite->id;
}

$config = config('session');
$encrypter = $app->make('encrypter');
$session = $app->make('session')->driver();
$old = $request->cookies->get($config['cookie']);
if (is_string($old) && $old !== '') {
    try {
        $id = CookieValuePrefix::validate($config['cookie'], $encrypter->decrypt($old, false), $encrypter->getAllKeys());
        if (is_string($id) && $id !== '') {
            $session->setId($id);
        }
    } catch (Throwable) {
    }
}
$session->start();
$request->setLaravelSession($session);
$intended = $session->pull('url.intended');
if ($next === '/' && is_string($intended)) {
    $u = parse_url($intended);
    if (($u['host'] ?? '') === parse_url((string) config('app.url'), PHP_URL_HOST)) {
        $candidate = ($u['path'] ?? '/').(isset($u['query']) ? '?'.$u['query'] : '');
        if (preg_match('#^/(?!/)[^\\\\\s]*$#', $candidate)) {
            $next = $candidate;
        }
    }
}
Auth::guard('web')->login($user);
$session->save();

$value = $encrypter->encrypt(
    CookieValuePrefix::create($config['cookie'], $encrypter->getKey()).$session->getId(),
    false,
);

$response = new RedirectResponse($next, 302, ['Cache-Control' => 'no-store']);
$response->headers->setCookie(new Cookie(
    $config['cookie'],
    $value,
    time() + ((int) $config['lifetime']) * 60,
    $config['path'] ?? '/',
    $config['domain'] ?? null,
    true,
    true,
    false,
    $config['same_site'] ?? 'lax',
));
$response->send();
