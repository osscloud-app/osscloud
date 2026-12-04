<?php

// TryPost's own Horizon config (copied aside at start, stack/social.yaml) with
// one supervisor for every queue: HORIZON_WORKERS workers (default 3) take
// jobs in the order below, publishing first.

declare(strict_types=1);

$config = require '/usr/local/share/oss/horizon.upstream.php';

$queues = collect($config['defaults'])->pluck('queue')->flatten()->unique()->values();
$first = collect($config['defaults']['social-publishing']['queue'] ?? [])
    ->merge(['default', 'broadcasts', 'webhooks', 'rss-feeds']);
$queues = $first->merge($queues->diff($first))->filter()->unique()->values()->all();

$config['defaults'] = [
    'all' => [
        'connection' => 'redis',
        'queue' => $queues,
        'balance' => false,
        'minProcesses' => (int) env('HORIZON_WORKERS', 3),
        'maxProcesses' => (int) env('HORIZON_WORKERS', 3),
        'maxTime' => 0,
        'maxJobs' => 0,
        'memory' => 256,
        'tries' => 1,
        'timeout' => collect($config['defaults'])->max('timeout'),
        'nice' => 0,
    ],
];
$config['environments'] = ['production' => ['all' => []], 'local' => ['all' => []]];

return $config;
