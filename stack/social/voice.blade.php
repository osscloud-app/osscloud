{{-- The brand voice (People > Branding), from the social images service, kept a minute. Empty when it isn't set or doesn't answer. --}}
@php
    $ossVoice = rescue(static fn (): string => (string) \Illuminate\Support\Facades\Cache::remember('oss-brand-voice', 60, static fn (): string => (string) \Illuminate\Support\Facades\Http::withHeaders(['X-Render-Key' => (string) getenv('OSS_RENDER_KEY')])
        ->timeout(3)
        ->get((getenv('OSS_IMAGES_URL') ?: 'http://social-images:8080').'/brand')
        ->throw()
        ->json('voice_prompt', '')), '', false);
@endphp
@if(filled($ossVoice))
{!! $ossVoice !!}

When you edit an existing caption, keep its meaning and only bring its wording into this voice.
@endif
