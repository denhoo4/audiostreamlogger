/**
 * OpenAPI 3 document builder for the api service.
 *
 * Pure module: NO DB handle, NO session, NO server side effects. It only
 * describes the hand-written Express routes (routes/*.js) as an OpenAPI 3.0
 * document generated from zod schemas via @asteasolutions/zod-to-openapi, so a
 * `node --test` test can `require` it directly and assert the document's shape
 * without booting the app (index.js is not requireable — it opens the DB and
 * exit(1)s on failure).
 *
 * The real endpoints (methods, paths, auth, request bodies, response shapes)
 * were read from the route files; this file does not invent endpoints. Where a
 * response is a deeply nested browse/analysis tree or a binary stream, a
 * permissive schema with a description is used on purpose (correctness over
 * exhaustive field detail).
 */
const { z } = require('zod');
const {
    OpenAPIRegistry,
    OpenApiGeneratorV3,
    extendZodWithOpenApi,
} = require('@asteasolutions/zod-to-openapi');

extendZodWithOpenApi(z);

// ---------------------------------------------------------------------------
// Shared error schemas (the api uses the same shapes everywhere).
// ---------------------------------------------------------------------------
const ErrorResponse = z
    .object({
        error: z.string(),
        field: z.string().optional(),
    })
    .openapi('ErrorResponse');

const AuthRequiredResponse = z
    .object({ error: z.literal('authentication required') })
    .openapi('AuthRequiredResponse');

// ---------------------------------------------------------------------------
// Domain schemas (grounded in the route/service code).
// ---------------------------------------------------------------------------
const StreamInput = z
    .object({
        country: z.string().openapi({ example: 'NL' }),
        name: z.string().openapi({ example: 'Test Stream' }),
        folder: z.string().openapi({ example: 'test_stream' }),
        url: z.string().url().openapi({ example: 'https://example.com/stream' }),
        codec: z
            .enum(['mp3', 'opus', 'aac', 'flac'])
            .optional()
            .openapi({
                example: 'mp3',
                description:
                    'Recording codec. Defaults to mp3 when omitted. Lossy ' +
                    'codecs (mp3/opus/aac) take bitrate_kbps; the lossless ' +
                    'codec (flac) takes bit_depth.',
            }),
        bitrate_kbps: z
            .number()
            .int()
            .nullable()
            .optional()
            .openapi({
                example: 160,
                description:
                    'Target bitrate (kbps) for a lossy codec; null/omitted ' +
                    'for flac. Must be from the codec bitrate set.',
            }),
        bit_depth: z
            .number()
            .int()
            .nullable()
            .optional()
            .openapi({
                example: 16,
                description:
                    'PCM sample bit depth (16 or 24) for flac; null/omitted ' +
                    'for lossy codecs.',
            }),
        retention_hours: z
            .number()
            .int()
            .min(1)
            .max(8760)
            .nullable()
            .optional()
            .openapi({
                example: 48,
                description:
                    'Per-stream retention override in hours (1..8760); ' +
                                        'null/omitted uses the global log_retention.',
            }),
        kind: z
            .enum(['audio', 'video'])
            .optional()
            .openapi({
                example: 'audio',
                description:
                    "Stream kind, default 'audio'. A video stream is " +
                    'recorded as delivered (no codec fields) and gets a ' +
                    'derived audio stream. May be changed on update (conversion): audio -> ' +
                    'video is refused (422) when the source has no video, past ' +
                    'recordings are kept and new hours follow the new kind.',
            }),
        source_type: z
            .enum(['hls', 'npo'])
            .optional()
            .openapi({
                example: 'hls',
                description:
                    "'hls' (default) uses url as the stream URL; 'npo' " +
                    '(video only) treats url as an NPO station page and ' +
                    'resolves a fresh HLS URL for every recording attempt.',
            }),
        resolver_config: z
            .object({
                profileName: z.string().optional(),
                drmType: z.string().optional(),
            })
            .nullable()
            .optional()
            .openapi({
                description:
                    'Resolver settings for source_type npo (profileName, drmType).',
            }),
    })
    .openapi('StreamInput');

const StreamTestUrlInput = z
    .object({
        url: z.string().openapi({ example: 'https://example.com/stream' }),
    })
    .openapi('StreamTestUrlInput');

const StreamTestResult = z
    .object({
        reachable: z.boolean(),
        status: z.number().int().optional(),
        contentType: z.string().optional(),
        detail: z.string().openapi({ example: 'reachable audio stream' }),
        detectedCodec: z
            .string()
            .optional()
            .openapi({
                example: 'aac',
                description:
                    'ffprobe-detected source codec on a terminal 2xx (null ' +
                    'when not detected).',
            }),
        detectedBitrateKbps: z
            .number()
            .int()
            .optional()
            .openapi({
                example: 192,
                description:
                    'ffprobe-detected source bitrate in kbps (null when not ' +
                    'detected).',
            }),
        formatName: z
            .string()
            .optional()
            .openapi({
                example: 'aac',
                description:
                    "ffprobe container format_name (null when not detected).",
            }),
        suggested: z
            .object({
                codec: z.enum(['mp3', 'opus', 'aac', 'flac']),
                bitrate_kbps: z.number().int().nullable(),
                bit_depth: z.number().int().nullable(),
            })
            .optional()
            .openapi({
                description:
                    'Recording-quality pre-fill derived from the detected ' +
                    'source; mp3/192 fallback when nothing was detected.',
            }),
        resolution: z
            .object({
                strategy: z.enum(['direct', 'npo', 'scan', 'playlist']).nullable(),
                mode: z.enum(['direct', 'tokenless', 'dynamic']).nullable(),
                tokenised: z.boolean().nullable(),
                tokenless: z.object({
                    works: z.boolean().nullable(),
                    tried: z.array(z.object({ label: z.string(), ok: z.boolean(), reason: z.string() })),
                }),
                streamUrl: z.string().nullable().openapi({
                    description: 'Redacted label of the resolved stream (host + path, long segments, query and userinfo hidden).',
                }),
                candidates: z.array(z.object({ label: z.string(), source: z.string(), accepted: z.boolean(), reason: z.string() })),
                notes: z.array(z.string()),
            })
            .optional()
            .openapi({
                description:
                    'How the URL was resolved (strategy chain: direct, NPO, playlist file, web page scan), ' +
                    'whether the stream URL carries a token and whether it also works without. The resolved URL itself is never returned.',
            }),
    })
    .openapi('StreamTestResult');

const Stream = StreamInput.extend({
    id: z.number().int(),
        sort_order: z.number().int().nullable(),
    resolver_state: z.record(z.string(), z.unknown()).nullable().optional().openapi({
        description:
            'Read-only resolver state written by the recorder: strategy, mode (direct | tokenless | dynamic), ' +
            'last verification time and the consecutive-failure counter. Never contains a tokenised URL; ignored on PUT/POST.',
    }),
    derived_from: z.number().int().nullable().openapi({
        description:
            'Set on the derived audio stream of a video stream (read-only, ' +
            'PUT/DELETE answer 409).',
    }),
    video_container: z.string().nullable().optional(),
    probe_json: z.record(z.string(), z.unknown()).nullable().optional(),
    derived: z
        .object({ id: z.number().int(), folder: z.string() })
        .optional()
        .openapi({ description: 'In the response of creating a video stream or converting audio -> video.' }),
    conversion: z
        .object({
            from: z.enum(['audio', 'video']),
            to: z.enum(['audio', 'video']),
            effective: z.literal('next_hour'),
        })
        .optional()
        .openapi({ description: 'Only in the response of a PUT that changed the kind.' }),
    created_at: z.string(),
    updated_at: z.string(),
}).openapi('Stream');

const SettingsEntry = z
    .object({
        country: z.string(),
        name: z.string(),
        folder: z.string(),
        url: z.string(),
        codec: z.enum(['mp3', 'opus', 'aac', 'flac']).openapi({
            example: 'mp3',
            description:
                'Recording codec; the player derives the file extension from ' +
                                'it (codec === extension for mp3/opus/aac/flac).',
        }),
        kind: z.enum(['audio', 'video']),
        audio_folder: z.string().openapi({
            description:
                'Folder holding the audio files: the stream folder for audio, ' +
                'the derived <folder>-audio folder for a video stream.',
        }),
        has_video_history: z.boolean().openapi({
            description:
                'True for a video stream and for an audio stream that has video hours ' +
                'from before a conversion (the player then asks /api/video/hour first).',
        }),
    })
    .openapi('SettingsEntry');

const Job = z
    .object({
        id: z.number().int(),
        type: z.string(),
        status: z.string(),
        source: z.string().nullable().optional(),
        output: z.string().nullable().optional(),
        created_at: z.string().nullable().optional(),
        started_at: z.string().nullable().optional(),
        finished_at: z.string().nullable().optional(),
    })
    .openapi('Job');

const Schedule = z
    .object({
        type: z.string(),
        enabled: z.union([z.boolean(), z.number()]).optional(),
        frequency: z.string().nullable().optional(),
        minute: z.number().int().nullable().optional(),
        hour: z.number().int().nullable().optional(),
        day_of_week: z.number().int().nullable().optional(),
    })
    .openapi('Schedule');

const ScheduleUpdate = z
    .object({
        enabled: z.boolean().optional(),
        frequency: z.string().optional(),
        minute: z.number().int().optional(),
        hour: z.number().int().optional(),
        day_of_week: z.number().int().optional(),
    })
    .openapi('ScheduleUpdate');

const WorkerStatus = z
    .object({
        last_heartbeat: z.string().nullable(),
        status: z.string().nullable(),
        current_job: Job.nullable(),
    })
    .openapi('WorkerStatus');

const AnalysisSummary = z
    .object({
        per_stream: z.array(z.record(z.string(), z.any())),
        overall: z.record(z.string(), z.any()),
    })
    .openapi('AnalysisSummary');

const AnalysisGaps = z
    .object({
        folder: z.string(),
        start: z.string(),
        end: z.string(),
        expected_count: z.number().int(),
        present_count: z.number().int(),
        missing: z.array(z.object({ date: z.string(), hour: z.number().int() })),
        coverage_ratio: z.number(),
    })
    .openapi('AnalysisGaps');

const StreamHealth = z
    .object({
        folder: z.string(),
        name: z.string(),
        recordingNow: z.boolean(),
        last24h: z.object({
            complete: z.boolean(),
            gapCount: z.number().int(),
            gaps: z.array(
                z.object({ date: z.string(), hour: z.string() })
            ),
        }),
        lastSlotStatus: z.string().nullable(),
    })
    .openapi('StreamHealth');

const StreamHealthResponse = z
    .object({
        window_hours: z.number().int(),
        generated_slot: z.object({ date: z.string(), hour: z.string() }),
        counts: z.object({
            total: z.number().int(),
            recordingNow: z.number().int(),
            notRecording: z.number().int(),
        }),
        streams: z.array(StreamHealth),
    })
    .openapi('StreamHealthResponse');

const StorageEstimate = z
    .object({
        retention_hours: z.number(),
        actual_bytes: z.number(),
        projection: z.object({
            retentionHours: z.number(),
            totalProjectedBytes: z.number(),
            perStream: z.array(
                z.object({
                    folder: z.string(),
                    name: z.string(),
                    bytesPerHour: z.number(),
                    source: z.enum(['measured', 'estimated']),
                    projectedBytes: z.number(),
                })
            ),
        }),
    })
    .openapi('StorageEstimate');

const BackupImport = z
    .object({
        streams: z.array(StreamInput).optional(),
        app_config: z.record(z.string(), z.any()).optional(),
    })
    .openapi('BackupImport');

const BackupImportResult = z
    .object({
        imported: z.number().int(),
        updated: z.number().int(),
        skipped: z.array(z.record(z.string(), z.any())),
        config_applied: z.array(z.string()),
        config_skipped: z.array(z.record(z.string(), z.any())),
    })
    .openapi('BackupImportResult');

/**
 * Build the OpenAPI 3.0 document. Pure — safe to call from a test or a route.
 * @returns {object} the generated OpenAPI 3.0 document.
 */
function buildOpenApiDocument() {
    const registry = new OpenAPIRegistry();

    // Session-cookie security scheme (express-session's connect.sid). Authed
    // routes reference it; public routes leave security empty.
    const sessionCookie = registry.registerComponent(
        'securitySchemes',
        'sessionCookie',
        {
            type: 'apiKey',
            in: 'cookie',
            name: 'connect.sid',
            description:
                'Session cookie issued by POST /auth/login. Admin-only API.',
        }
    );

    // Frontend-user session cookie (als_user). Only enforced while the master
    // switch "Require login for the player" is on.
    const userCookie = registry.registerComponent('securitySchemes', 'userCookie', {
        type: 'apiKey',
        in: 'cookie',
        name: 'als_user',
        description:
            'Frontend-user session cookie issued by POST /auth/app/login or the OIDC callback. ' +
            'Required for player routes only while auth_require_login is true.',
    });
    const userAuthed = [{ [userCookie.name]: [] }];

    const authed = [{ [sessionCookie.name]: [] }];

    const json = (schema) => ({ 'application/json': { schema } });
    const authErr = {
        401: {
            description: 'authentication required',
            content: json(AuthRequiredResponse),
        },
    };
    const validationErr = {
        400: { description: 'validation error', content: json(ErrorResponse) },
    };
    const serverErr = {
        500: { description: 'internal server error', content: json(ErrorResponse) },
    };

    // ---- system ---------------------------------------------------------
    registry.registerPath({
        method: 'get',
        path: '/healthz',
        tags: ['system'],
        summary: 'Liveness probe',
        responses: {
            200: {
                description: 'service alive',
                content: json(z.object({ status: z.literal('ok') })),
            },
        },
    });

    // ---- auth -----------------------------------------------------------
    registry.registerPath({
        method: 'post',
        path: '/auth/login',
        tags: ['auth'],
        summary: 'Log in and open a session (public)',
        request: {
            body: {
                content: json(
                    z.object({ username: z.string(), password: z.string() })
                ),
            },
        },
        responses: {
            200: {
                description: 'authenticated',
                content: json(
                    z.object({ authenticated: z.literal(true), username: z.string() })
                ),
            },
            400: { description: 'missing fields', content: json(ErrorResponse) },
            401: { description: 'invalid credentials', content: json(ErrorResponse) },
            ...serverErr,
        },
    });
    registry.registerPath({
        method: 'post',
        path: '/auth/logout',
        tags: ['auth'],
        summary: 'Destroy the session (public, idempotent)',
        responses: {
            200: {
                description: 'logged out',
                content: json(z.object({ ok: z.literal(true) })),
            },
        },
    });
    registry.registerPath({
        method: 'get',
        path: '/auth/me',
        tags: ['auth'],
        summary: 'Current auth state (public)',
        responses: {
            200: {
                description: 'auth state',
                content: json(
                    z.object({
                        authenticated: z.boolean(),
                        username: z.string().optional(),
                        // Signed in with the default password: every admin route
                        // answers 403 until it is changed.
                        mustChangePassword: z.boolean().optional(),
                    })
                ),
            },
        },
    });
    registry.registerPath({
        method: 'post',
        path: '/auth/change-password',
        tags: ['auth'],
        summary: 'Change the current user password',
        security: authed,
        request: {
            body: {
                content: json(
                    z.object({
                        currentPassword: z.string(),
                        newPassword: z.string(),
                    })
                ),
            },
        },
        responses: {
            200: {
                description: 'password changed',
                content: json(z.object({ ok: z.literal(true) })),
            },
            ...validationErr,
            ...authErr,
            ...serverErr,
        },
    });

    // ---- settings / app-config / streams (routes/api.js) ----------------
    registry.registerPath({
        method: 'get',
        path: '/api/settings',
        tags: ['streams'],
        summary: 'Stream list for the player selector (login wall when enabled)',
        security: userAuthed,
        responses: {
            200: {
                description: 'stream projections',
                content: json(z.array(SettingsEntry)),
            },
            ...serverErr,
        },
    });
    registry.registerPath({
        method: 'get',
        path: '/api/settings2',
        tags: ['streams'],
        summary: 'Nested browse tree (country → stream → folders) (login wall when enabled)',
        security: userAuthed,
        responses: {
            200: {
                description: 'nested browse tree (permissive shape)',
                content: json(z.record(z.string(), z.any())),
            },
            ...serverErr,
        },
    });
        registry.registerPath({
        method: 'get',
        path: '/api/video/hour',
        tags: ['streams'],
        summary: 'Video file of one recorded hour (login wall when enabled)',
        security: userAuthed,
        request: {
            query: z.object({
                folder: z.string().openapi({ example: 'npo3fm-video' }),
                date: z.string().openapi({ example: '2026-10-23' }),
                hour: z.string().openapi({ example: '14' }),
            }),
        },
        responses: {
            200: {
                description:
                    'available=false when the hour has no video file; final=false while the file is still being ' +
                    'recorded, not yet processed by the videofinalize job, a .ts file or unmerged parts ' +
                    '(the player disables the video switch). ' +
                    'av_offset_ms is the start of the audio in the video file: video position = audio position + av_offset_ms/1000.',
                content: json(
                    z.object({
                        available: z.boolean(),
                        final: z.boolean(),
                        url: z.string().optional(),
                        file: z.string().optional(),
                        ext: z.string().optional(),
                        container: z.string().optional(),
                        duration_seconds: z.number().nullable().optional(),
                        size_bytes: z.number().nullable().optional(),
                        width: z.number().nullable().optional(),
                        height: z.number().nullable().optional(),
                        video_codec: z.string().nullable().optional(),
                        av_offset_ms: z.number().nullable().optional(),
                        status: z.string().optional(),
                        audio: z
                            .object({ folder: z.string(), ext: z.string() })
                            .nullable()
                            .optional()
                            .openapi({
                                description:
                                    'The audio file of the hour: companion folder <folder>-audio or the plain audio/<folder> ' +
                                    '(old hours of a converted stream); null when none exists.',
                            }),
                    })
                ),
            },
            400: { description: 'invalid folder, date or hour', content: json(ErrorResponse) },
            ...serverErr,
        },
    });
    registry.registerPath({
        method: 'get',
        path: '/api/app-config/public',
        tags: ['streams'],
        summary: 'Public branding (page title)',
        responses: {
            200: {
                description: 'public config',
                content: json(
                    z.object({
                        title: z.string(),
                        default_stream_folder: z.string(),
                        country_order: z.array(z.string()),
                    })
                ),
            },
            ...serverErr,
        },
    });
    registry.registerPath({
        method: 'put',
        path: '/api/app-config/country-order',
        tags: ['streams'],
        summary: 'Set the explicit admin ordering of countries (ISO alpha-2 codes)',
        security: authed,
        request: {
            body: { content: json(z.object({ codes: z.array(z.string()) })) },
        },
        responses: {
            200: {
                description: 'updated country order',
                content: json(z.object({ country_order: z.array(z.string()) })),
            },
            ...validationErr,
            ...authErr,
            ...serverErr,
        },
    });
    registry.registerPath({
        method: 'put',
        path: '/api/app-config/default-stream',
        tags: ['streams'],
        summary: 'Set or clear the player default stream folder',
        security: authed,
        request: { body: { content: json(z.object({ folder: z.string() })) } },
        responses: {
            200: {
                description: 'updated default stream folder',
                content: json(z.object({ default_stream_folder: z.string() })),
            },
            ...validationErr,
            ...authErr,
            ...serverErr,
        },
    });
    registry.registerPath({
        method: 'put',
        path: '/api/app-config/title',
        tags: ['streams'],
        summary: 'Update the editable page title',
        security: authed,
        request: { body: { content: json(z.object({ title: z.string() })) } },
        responses: {
            200: {
                description: 'updated title',
                content: json(z.object({ title: z.string() })),
            },
            ...validationErr,
            ...authErr,
            ...serverErr,
        },
    });
    registry.registerPath({
        method: 'get',
        path: '/api/worker/status',
        tags: ['streams'],
        summary: 'Worker liveness + current job',
        security: authed,
        responses: {
            200: { description: 'worker status', content: json(WorkerStatus) },
            ...authErr,
            ...serverErr,
        },
    });
    registry.registerPath({
        method: 'get',
        path: '/api/streams',
        tags: ['streams'],
        summary: 'List streams (admin, with id + timestamps)',
        security: authed,
        responses: {
            200: { description: 'stream rows', content: json(z.array(Stream)) },
            ...authErr,
            ...serverErr,
        },
    });
    registry.registerPath({
        method: 'post',
        path: '/api/streams',
        tags: ['streams'],
        summary: 'Create a stream',
        security: authed,
        request: { body: { content: json(StreamInput) } },
        responses: {
            201: { description: 'created', content: json(Stream) },
            ...validationErr,
            ...authErr,
            409: {
                description: 'folder already in use',
                content: json(ErrorResponse),
            },
            ...serverErr,
        },
    });
    registry.registerPath({
        method: 'post',
        path: '/api/streams/test-url',
        tags: ['streams'],
        summary:
            'Advisory reachability probe for a stream URL (non-blocking "Test")',
        description:
            'Admin-only helper that checks whether a URL answers like a ' +
            'reachable audio stream. It does NOT persist anything and is NOT a ' +
            'gate on create/update. Validates http(s) URL first (400 on ' +
            'malformed/non-http(s) input), then probes with a bounded timeout; ' +
            'network/timeout/non-2xx/non-audio outcomes return 200 with ' +
            'reachable:false and a short detail.',
        security: authed,
        request: { body: { content: json(StreamTestUrlInput) } },
        responses: {
            200: {
                description: 'probe result (reachable true/false + detail)',
                content: json(StreamTestResult),
            },
            ...validationErr,
            ...authErr,
            ...serverErr,
        },
    });
    registry.registerPath({
        method: 'put',
        path: '/api/streams/reorder',
        tags: ['streams'],
        summary: 'Persist a new stream order (sort_order by array index)',
        security: authed,
        request: {
            body: {
                content: json(z.object({ order: z.array(z.number().int()) })),
            },
        },
        responses: {
            200: {
                description: 'reordered',
                content: json(z.object({ ok: z.literal(true) })),
            },
            ...validationErr,
            ...authErr,
            ...serverErr,
        },
    });
    registry.registerPath({
        method: 'put',
        path: '/api/streams/{id}',
        tags: ['streams'],
        summary: 'Update a stream (optionally converting it between audio and video)',
        description:
            'A changed `kind` converts the stream: the folder slug and every recording stay, new hours ' +
            'follow the new kind from the next hour. audio -> video first probes the URL like the Test ' +
            'button and answers 422 when the source has no video stream.',
        security: authed,
        request: {
            params: z.object({ id: z.coerce.number().int().openapi({ example: 1 }) }),
            body: { content: json(StreamInput) },
        },
        responses: {
            200: { description: 'updated (with `conversion` when the kind changed)', content: json(Stream) },
            ...validationErr,
            ...authErr,
            404: { description: 'stream not found', content: json(ErrorResponse) },
            409: {
                description: 'folder (or <folder>-audio) already in use, derived stream, or recording right now',
                content: json(ErrorResponse),
            },
            422: {
                description: 'audio -> video refused: the source has no video stream',
                content: json(ErrorResponse),
            },
            ...serverErr,
        },
    });
    registry.registerPath({
        method: 'delete',
        path: '/api/streams/{id}',
        tags: ['streams'],
        summary: 'Delete a stream (also while it is recording)',
        description:
            'Removes the rows and the on-disk folder(s). A running recording is stopped by ' +
            'the recorder within seconds and the current hour is lost (wasRecording=true).',
        security: authed,
        request: {
            params: z.object({ id: z.coerce.number().int().openapi({ example: 1 }) }),
        },
        responses: {
            200: {
                description: 'deleted',
                content: json(
                    z.object({
                        ok: z.literal(true),
                        folder: z.string(),
                        fsError: z.string().nullable(),
                        wasRecording: z.boolean(),
                    })
                ),
            },
            ...validationErr,
            ...authErr,
            404: { description: 'stream not found', content: json(ErrorResponse) },
            ...serverErr,
        },
    });

    // ---- jobs (routes/jobs.js, all authed) ------------------------------
    registry.registerPath({
        method: 'get',
        path: '/api/jobs',
        tags: ['jobs'],
        summary: 'List recent jobs',
        security: authed,
        request: {
            query: z.object({
                limit: z.coerce
                    .number()
                    .int()
                    .min(1)
                    .max(200)
                    .optional()
                    .openapi({ description: 'default 50', example: 50 }),
            }),
        },
        responses: {
            200: { description: 'recent jobs', content: json(z.array(Job)) },
            ...validationErr,
            ...authErr,
            ...serverErr,
        },
    });
    registry.registerPath({
        method: 'post',
        path: '/api/jobs',
        tags: ['jobs'],
        summary: 'Enqueue a manual job',
        security: authed,
        request: {
            body: {
                content: json(
                    z.object({
                        type: z.enum(['cleaner', 'peakfilegenerator', 'reconcile', 'videofinalize']),
                    })
                ),
            },
        },
        responses: {
            201: { description: 'enqueued', content: json(Job) },
            ...validationErr,
            ...authErr,
            ...serverErr,
        },
    });
    registry.registerPath({
        method: 'get',
        path: '/api/jobs/schedules',
        tags: ['jobs'],
        summary: 'List schedules',
        security: authed,
        responses: {
            200: { description: 'schedules', content: json(z.array(Schedule)) },
            ...authErr,
            ...serverErr,
        },
    });
    registry.registerPath({
        method: 'put',
        path: '/api/jobs/schedules/{type}',
        tags: ['jobs'],
        summary: 'Update a schedule',
        security: authed,
        request: {
            params: z.object({
                type: z.enum(['cleaner', 'peakfilegenerator', 'reconcile', 'videofinalize']),
            }),
            body: { content: json(ScheduleUpdate) },
        },
        responses: {
            200: { description: 'updated schedule', content: json(Schedule) },
            ...validationErr,
            ...authErr,
            404: { description: 'schedule not found', content: json(ErrorResponse) },
            ...serverErr,
        },
    });
    registry.registerPath({
        method: 'get',
        path: '/api/jobs/config/log_retention',
        tags: ['jobs'],
        summary: 'Current log-retention hours',
        security: authed,
        responses: {
            200: {
                description: 'retention',
                content: json(z.object({ hours: z.number().nullable() })),
            },
            ...authErr,
            ...serverErr,
        },
    });
    registry.registerPath({
        method: 'put',
        path: '/api/jobs/config/log_retention',
        tags: ['jobs'],
        summary: 'Set log-retention hours (1..8760)',
        security: authed,
        request: {
            body: {
                content: json(
                    z.object({ hours: z.number().int().min(1).max(8760) })
                ),
            },
        },
        responses: {
            200: {
                description: 'updated',
                content: json(z.object({ hours: z.number() })),
            },
            ...validationErr,
            ...authErr,
            ...serverErr,
        },
    });
    registry.registerPath({
        method: 'get',
        path: '/api/jobs/stream',
        tags: ['jobs'],
        summary: 'Live job feed (Server-Sent Events)',
        description:
            'Server-Sent Events stream (text/event-stream). Emits `snapshot` on ' +
            'connect, `job` on any row change, and `ping` keep-alives. Not a ' +
            'JSON response body.',
        security: authed,
        responses: {
            200: {
                description: 'event stream',
                content: { 'text/event-stream': {} },
            },
            ...authErr,
        },
    });

    // ---- analysis (routes/analysis.js, all authed) ----------------------
    registry.registerPath({
        method: 'get',
        path: '/api/analysis/summary',
        tags: ['analysis'],
        summary: 'Per-stream + overall recording roll-up',
        security: authed,
        responses: {
            200: { description: 'summary', content: json(AnalysisSummary) },
            ...authErr,
            ...serverErr,
        },
    });
    registry.registerPath({
        method: 'get',
        path: '/api/analysis/gaps',
        tags: ['analysis'],
        summary: 'Hourly coverage gaps for one folder over a date range',
        security: authed,
        request: {
            query: z.object({
                folder: z.string().openapi({ example: 'test_stream' }),
                start: z.string().openapi({ example: '2026-01-01' }),
                end: z.string().openapi({ example: '2026-01-02' }),
            }),
        },
        responses: {
            200: { description: 'gap analysis', content: json(AnalysisGaps) },
            ...validationErr,
            ...authErr,
            ...serverErr,
        },
    });
    registry.registerPath({
        method: 'get',
        path: '/api/analysis/stream-health',
        tags: ['analysis'],
        summary:
            'Per-stream two-signal health: recording-now check + last-24h gap summary',
        security: authed,
        request: {
            query: z.object({
                windowHours: z.coerce
                    .number()
                    .int()
                    .min(1)
                    .max(168)
                    .optional()
                    .openapi({ description: 'default 24', example: 24 }),
            }),
        },
        responses: {
            200: {
                description: 'stream health',
                content: json(StreamHealthResponse),
            },
            ...validationErr,
            ...authErr,
            ...serverErr,
        },
    });
    registry.registerPath({
        method: 'get',
        path: '/api/analysis/storage-estimate',
        tags: ['analysis'],
        summary:
            'Projected steady-state disk usage per stream + total, plus actual on-disk bytes',
        security: authed,
        responses: {
            200: {
                description: 'storage estimate',
                content: json(StorageEstimate),
            },
            ...authErr,
            ...serverErr,
        },
    });

    // ---- branding (routes/branding.js) ----------------------------------
    registry.registerPath({
        method: 'post',
        path: '/api/branding/favicon',
        tags: ['branding'],
        summary: 'Upload a favicon (raw binary, ≤1 MiB)',
        security: authed,
        request: {
            body: {
                content: {
                    'image/png': { schema: { type: 'string', format: 'binary' } },
                    'image/x-icon': { schema: { type: 'string', format: 'binary' } },
                    'image/vnd.microsoft.icon': {
                        schema: { type: 'string', format: 'binary' },
                    },
                    'image/svg+xml': {
                        schema: { type: 'string', format: 'binary' },
                    },
                },
            },
        },
        responses: {
            200: {
                description: 'stored',
                content: json(
                    z.object({ ok: z.literal(true), mime: z.string() })
                ),
            },
            ...validationErr,
            ...authErr,
            ...serverErr,
        },
    });
    registry.registerPath({
        method: 'get',
        path: '/api/branding/favicon',
        tags: ['branding'],
        summary: 'Serve the stored favicon or a bundled default (public)',
        responses: {
            200: {
                description: 'favicon image',
                content: {
                    'image/png': { schema: { type: 'string', format: 'binary' } },
                    'image/x-icon': { schema: { type: 'string', format: 'binary' } },
                    'image/svg+xml': {
                        schema: { type: 'string', format: 'binary' },
                    },
                },
            },
        },
    });

    // ---- notification center (routes/notifications.js, all authed) ------
    const NotificationField = z.object({
        set: z.boolean(),
        hint: z.string().optional().describe('secrets only: last 4 characters, never the value'),
        value: z.string().optional().describe('only for a field that is not secret'),
    });
    const NotificationRules = z
        .object({
            events: z.record(z.string(), z.boolean()),
            quiet: z.object({ enabled: z.boolean(), start: z.string(), end: z.string() }),
            reminders: z.boolean(),
        })
        .openapi('NotificationRules');
    const NotificationSettings = z
        .object({
            channels: z.record(
                z.string(),
                z.object({
                    enabled: z.boolean(),
                    configured: z.boolean(),
                    fields: z.record(z.string(), NotificationField),
                    last_ping: z
                        .object({ at: z.string(), ok: z.boolean(), error: z.string().optional() })
                        .nullable()
                        .optional()
                        .describe('healthchecks only'),
                })
            ),
            rules: NotificationRules,
        })
        .openapi('NotificationSettings');
    const NotificationCenter = NotificationSettings.extend({
        open: z.array(
            z.object({ key: z.string(), kind: z.string(), opened_at: z.string(), text: z.string().nullable() })
        ),
        recent: z.array(
            z.object({
                id: z.number().int(),
                created_at: z.string(),
                kind: z.string(),
                op: z.enum(['open', 'resolve', 'remind']),
                text: z.string(),
                deliveries: z.array(
                    z.object({
                        channel: z.string(),
                        status: z.enum(['pending', 'sent', 'failed']),
                        error: z.string().nullable(),
                        sent_at: z.string().nullable(),
                    })
                ),
            })
        ),
    }).openapi('NotificationCenter');
    const channelParam = z.object({ id: z.enum(['pushover', 'telegram', 'healthchecks']) });
    const channelFields = z
        .record(z.string(), z.string())
        .optional()
        .describe('write-only; a field left out keeps its value, an empty string clears it');
    registry.registerPath({
        method: 'get',
        path: '/api/notifications',
        tags: ['notifications'],
        summary: 'Notification settings (without secrets), open problems and recent messages',
        security: authed,
        responses: {
            200: { description: 'notification center', content: json(NotificationCenter) },
            ...authErr,
            ...serverErr,
        },
    });
    registry.registerPath({
        method: 'put',
        path: '/api/notifications/rules',
        tags: ['notifications'],
        summary: 'Choose the events, the quiet hours and the daily reminder',
        security: authed,
        request: { body: { content: json(NotificationRules.partial()) } },
        responses: {
            200: { description: 'updated settings', content: json(NotificationSettings) },
            400: { description: 'validation error', content: json(ErrorResponse) },
            ...authErr,
            ...serverErr,
        },
    });
    registry.registerPath({
        method: 'put',
        path: '/api/notifications/channels/{id}',
        tags: ['notifications'],
        summary: 'Set up a channel or switch it on or off',
        security: authed,
        request: {
            params: channelParam,
            body: { content: json(z.object({ enabled: z.boolean().optional(), fields: channelFields })) },
        },
        responses: {
            200: { description: 'updated settings', content: json(NotificationSettings) },
            400: { description: 'validation error', content: json(ErrorResponse) },
            404: { description: 'unknown channel', content: json(ErrorResponse) },
            ...authErr,
            ...serverErr,
        },
    });
    registry.registerPath({
        method: 'post',
        path: '/api/notifications/channels/{id}/test',
        tags: ['notifications'],
        summary: 'Send one test message, or one ping to Healthchecks',
        security: authed,
        request: { params: channelParam, body: { content: json(z.object({ fields: channelFields })) } },
        responses: {
            200: { description: 'sent', content: json(z.object({ ok: z.boolean() })) },
            400: { description: 'missing or invalid field', content: json(ErrorResponse) },
            404: { description: 'unknown channel', content: json(ErrorResponse) },
            502: { description: 'the service refused it or could not be reached', content: json(ErrorResponse) },
            ...authErr,
        },
    });
    // ---- frontend-user login (routes/app-auth.js, routes/admin-auth.js) ---
    const LoginRequired = z.object({ error: z.literal('login_required') }).openapi('LoginRequiredResponse');
    const AppUser = z
        .object({
            id: z.number().int(),
            email: z.string(),
            name: z.string().nullable(),
            status: z.enum(['active', 'pending', 'blocked']),
            source: z.enum(['admin', 'domain', 'self']),
            methods: z.array(z.enum(['local', 'google', 'microsoft'])),
            identities: z.array(
                z.object({ id: z.number().int(), provider: z.string(), tid: z.string(), created_at: z.string() })
            ),
            hasPassword: z.boolean(),
            created_at: z.string(),
            last_login_at: z.string().nullable(),
        })
        .openapi('AppUser');
    const ProviderView = z.object({
        enabled: z.boolean(),
        clientId: z.string(),
        secretConfigured: z.boolean().describe('the secret itself is never returned'),
        redirectUri: z.string().nullable(),
    });
    const AuthSettings = z
        .object({
            requireLogin: z.boolean(),
            publicBaseUrl: z.string(),
            allowedDomains: z.array(z.string()),
            sessionDays: z.number().int().min(1).max(90),
            google: ProviderView,
            microsoft: ProviderView.extend({
                tenant: z.string(),
                allowedTenantIds: z.array(z.string()),
            }),
            discoveryOverrideAllowed: z.boolean(),
            counts: z.object({
                active: z.number(),
                pending: z.number(),
                blocked: z.number(),
                pendingCap: z.number(),
                pendingFull: z.boolean(),
            }),
        })
        .openapi('AuthSettings');
    const AuthSettingsUpdate = z
        .object({
            requireLogin: z.boolean().optional(),
            publicBaseUrl: z.string().nullable().optional(),
            allowedDomains: z.array(z.string()).optional(),
            sessionDays: z.number().int().min(1).max(90).optional(),
            google: z
                .object({
                    enabled: z.boolean().optional(),
                    clientId: z.string().optional(),
                    clientSecret: z.string().optional().describe('write-only; empty keeps the stored secret'),
                    clearClientSecret: z.boolean().optional(),
                })
                .optional(),
            microsoft: z
                .object({
                    enabled: z.boolean().optional(),
                    clientId: z.string().optional(),
                    clientSecret: z.string().optional(),
                    clearClientSecret: z.boolean().optional(),
                    tenant: z.string().optional(),
                    allowedTenantIds: z.array(z.string()).optional(),
                })
                .optional(),
        })
        .openapi('AuthSettingsUpdate');
    const idParam = z.object({ id: z.string().openapi({ example: '1' }) });
    const noContent = { 204: { description: 'done' } };
    const notFound = { 404: { description: 'not found', content: json(ErrorResponse) } };
    const badReq = { 400: { description: 'validation error', content: json(ErrorResponse) } };
    const adminRoute = (method, path, summary, extra = {}) =>
        registry.registerPath({
            method,
            path,
            tags: ['frontend-auth'],
            summary,
            security: authed,
            responses: { ...authErr, ...serverErr, ...extra.responses },
            ...(extra.request ? { request: extra.request } : {}),
        });
    adminRoute('get', '/api/admin/auth/settings', 'Read frontend-login settings (secrets are never returned)', {
        responses: { 200: { description: 'settings', content: json(AuthSettings) } },
    });
    adminRoute('put', '/api/admin/auth/settings', 'Update frontend-login settings (partial)', {
        request: { body: { content: json(AuthSettingsUpdate) } },
        responses: { 200: { description: 'updated settings', content: json(AuthSettings) }, ...badReq },
    });
    adminRoute('get', '/api/admin/auth/users', 'List frontend users (pending first)', {
        responses: { 200: { description: 'users', content: json(z.array(AppUser)) } },
    });
    adminRoute('post', '/api/admin/auth/users', 'Add a frontend user to the allow-list', {
        request: {
            body: {
                content: json(
                    z.object({ email: z.string(), name: z.string().optional(), password: z.string().optional() })
                ),
            },
        },
        responses: {
            201: { description: 'created', content: json(AppUser) },
            409: { description: 'email already exists', content: json(ErrorResponse) },
            ...badReq,
        },
    });
    adminRoute('patch', '/api/admin/auth/users/{id}', 'Edit name / email', {
        request: { params: idParam, body: { content: json(z.object({ name: z.string().optional(), email: z.string().optional() })) } },
        responses: { 200: { description: 'user', content: json(AppUser) }, ...notFound, ...badReq },
    });
    adminRoute('post', '/api/admin/auth/users/{id}/approve', 'Approve a pending (or unblock a blocked) user', {
        request: { params: idParam },
        responses: { 200: { description: 'user', content: json(AppUser) }, ...notFound },
    });
    adminRoute('post', '/api/admin/auth/users/{id}/block', 'Block / deny a user and revoke their sessions', {
        request: { params: idParam },
        responses: { 200: { description: 'user', content: json(AppUser) }, ...notFound },
    });
    adminRoute('put', '/api/admin/auth/users/{id}/password', 'Set or reset the local password (revokes sessions)', {
        request: { params: idParam, body: { content: json(z.object({ password: z.string() })) } },
        responses: { ...noContent, ...notFound, ...badReq },
    });
    adminRoute('delete', '/api/admin/auth/users/{id}/password', 'Remove the local password', {
        request: { params: idParam },
        responses: { ...noContent, ...notFound },
    });
    adminRoute('delete', '/api/admin/auth/users/{id}/identities/{identityId}', 'Unlink a Google/Microsoft identity', {
        request: { params: z.object({ id: z.string(), identityId: z.string() }) },
        responses: { ...noContent, ...notFound },
    });
    adminRoute('delete', '/api/admin/auth/users/{id}', 'Delete a user (identities and sessions cascade)', {
        request: { params: idParam },
        responses: { ...noContent, ...notFound },
    });

    registry.registerPath({
        method: 'get',
        path: '/auth/app/config',
        tags: ['frontend-auth'],
        summary: 'Login page bootstrap: switch state, title and usable providers (public)',
        responses: {
            200: {
                description: 'config',
                content: json(
                    z.object({
                        loginRequired: z.boolean(),
                        title: z.string(),
                        localEnabled: z.boolean(),
                        providers: z.array(z.object({ id: z.string(), label: z.string() })),
                    })
                ),
            },
            ...serverErr,
        },
    });
    registry.registerPath({
        method: 'get',
        path: '/auth/app/me',
        tags: ['frontend-auth'],
        summary: 'Current frontend-user state (always 200)',
        responses: {
            200: {
                description: 'state',
                content: json(
                    z.object({
                        authenticated: z.boolean(),
                        loginRequired: z.boolean(),
                        user: z.object({ email: z.string(), name: z.string().nullable(), hasPassword: z.boolean() }).optional(),
                    })
                ),
            },
            ...serverErr,
        },
    });
    registry.registerPath({
        method: 'post',
        path: '/auth/app/login',
        tags: ['frontend-auth'],
        summary: 'Local email + password login (public; Origin-checked and rate limited)',
        request: {
            body: { content: json(z.object({ email: z.string(), password: z.string(), next: z.string().optional() })) },
        },
        responses: {
            200: { description: 'logged in; sets the als_user cookie', content: json(z.object({ ok: z.boolean(), next: z.string() })) },
            400: { description: 'invalid request', content: json(ErrorResponse) },
            401: { description: 'invalid credentials', content: json(ErrorResponse) },
            403: { description: 'bad origin or account disabled', content: json(ErrorResponse) },
            429: { description: 'too many attempts', content: json(ErrorResponse) },
            ...serverErr,
        },
    });
    registry.registerPath({
        method: 'post',
        path: '/auth/app/logout',
        tags: ['frontend-auth'],
        summary: 'Destroy the frontend-user session (idempotent)',
        responses: { 200: { description: 'ok', content: json(z.object({ ok: z.boolean() })) }, ...serverErr },
    });
    registry.registerPath({
        method: 'post',
        path: '/auth/app/change-password',
        tags: ['frontend-auth'],
        summary: 'Change the own local password (needs a user session)',
        security: userAuthed,
        request: { body: { content: json(z.object({ current: z.string(), new: z.string() })) } },
        responses: {
            200: { description: 'changed', content: json(z.object({ ok: z.boolean() })) },
            400: { description: 'invalid request', content: json(ErrorResponse) },
            401: { description: 'login required', content: json(LoginRequired) },
            429: { description: 'too many attempts', content: json(ErrorResponse) },
            ...serverErr,
        },
    });

    // ---- backup (routes/backup.js, all authed) --------------------------
    registry.registerPath({
        method: 'get',
        path: '/api/backup/export',
        tags: ['backup'],
        summary: 'Download a JSON backup of streams + safe config',
        security: authed,
        responses: {
            200: {
                description: 'JSON attachment',
                content: json(z.record(z.string(), z.any())),
            },
            ...authErr,
            ...serverErr,
        },
    });
    registry.registerPath({
        method: 'get',
        path: '/api/backup/db',
        tags: ['backup'],
        summary: 'Download the raw SQLite database file',
        security: authed,
        responses: {
            200: {
                description: 'octet-stream attachment (app.db)',
                content: {
                    'application/octet-stream': {
                        schema: { type: 'string', format: 'binary' },
                    },
                },
            },
            ...authErr,
            404: {
                description: 'database file not found',
                content: json(ErrorResponse),
            },
            ...serverErr,
        },
    });
    registry.registerPath({
        method: 'post',
        path: '/api/backup/import',
        tags: ['backup'],
        summary: 'Import streams + apply safe config (≤5 MB body)',
        security: authed,
        request: { body: { content: json(BackupImport) } },
        responses: {
            200: { description: 'import result', content: json(BackupImportResult) },
            ...validationErr,
            ...authErr,
            ...serverErr,
        },
    });

    // ---- util (routes/util.js) ------------------------------------------
    registry.registerPath({
        method: 'post',
        path: '/util/selection-export',
        tags: ['util'],
        summary: 'Export a trimmed slice of a recording (login wall when enabled)',
        description:
            'Re-encodes a trimmed clip of a recording in the source ' +
            "container. The optional `ext` selects the codec/container " +
            '(mp3/opus/flac); it defaults to mp3 for backward-compatible ' +
            'callers. The response container follows `ext` (mp3→audio/mpeg, ' +
            'opus→audio/ogg, flac→audio/flac).',
        request: {
            body: {
                content: json(
                    z.object({
                        station_id: z.string(),
                        year: z.string(),
                        month: z.string(),
                        day: z.string(),
                        hour: z.string(),
                        startTime: z.union([z.string(), z.number()]),
                        endTime: z.union([z.string(), z.number()]),
                        ext: z
                            .enum(['mp3', 'opus', 'aac', 'flac'])
                            .optional()
                            .openapi({
                                example: 'mp3',
                                description:
                                    'Source/output container; defaults to mp3.',
                            }),
                    })
                ),
            },
        },
        security: userAuthed,
        responses: {
            200: {
                description:
                    'Exported audio file stream (mp3/opus/flac per ext)',
                content: {
                    'audio/mpeg': {
                        schema: { type: 'string', format: 'binary' },
                    },
                },
            },
            400: { description: 'invalid parameters (text body)' },
            404: { description: 'file not found (text body)' },
            500: { description: 'processing error (text body)' },
        },
    });

    const generator = new OpenApiGeneratorV3(registry.definitions);
    return generator.generateDocument({
        openapi: '3.0.0',
        info: {
            title: 'audiostreamlogger API',
            version: '0.1.0',
            description:
                'Internal, admin-only API: auth, settings/streams CRUD, jobs, ' +
                'analysis, backup, branding, and selection export. Served ' +
                'same-origin behind nginx under /api, /auth, and /util.',
        },
    });
}

module.exports = { buildOpenApiDocument };
