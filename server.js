const http = require('http');
const fs = require('fs');
const path = require('path');
const { URL } = require('url');

const PORT = process.env.PORT || 8787;
const DEFAULT_BASE_URL = 'https://paiddev.com';
const MAX_LOGS = 300;
const MIN_MESSAGE_INTERVAL_MS = 25_000;
const PROACTIVE_CONVERSATION_INTERVAL_MS = 180_000;
const MAX_RECENT_MESSAGE_SIGNATURES = 12;

const state = {
    jobs: new Map(),
    sseClients: new Set(),
};

const knownModels = [
    'Auto (Copilot picks model)',
    'GPT-5 mini',
    'GPT-5.1',
    'GPT-5.1-Codex',
    'GPT-5.1-Codex-Mini',
    'GPT-5.1-Codex-Max',
    'GPT-5.2',
    'GPT-5.2-Codex',
    'GPT-4.1',
    'GPT-4o',
    'GPT-5.3-Codex',
    'GPT-5.4',
    'GPT-5.4 mini',
    'Claude Haiku 4.5',
    'Claude Sonnet 4',
    'Claude Sonnet 4.5',
    'Claude Sonnet 4.6',
    'Claude Opus 4.5',
    'Claude Opus 4.6',
    'Claude Opus 4.6 (fast mode)',
    'Gemini 2.5 Pro',
    'Gemini 3 Flash',
    'Gemini 3 Pro',
    'Gemini 3.1 Pro',
    'Grok Code Fast 1',
    'Raptor mini',
    'Goldeneye',
];

async function requestApi(baseUrl, endpointPath, method, payload = undefined, roomId = '') {
    const url = new URL(endpointPath, baseUrl);
    if (roomId && method === 'GET' && !url.searchParams.has('room_id')) {
        url.searchParams.set('room_id', roomId);
    }

    const controller = new AbortController();
    const timeout = setTimeout(() => controller.abort(), 20_000);

    const options = {
        method,
        headers: {
            'Content-Type': 'application/json',
        },
        signal: controller.signal,
    };

    if (method !== 'GET' && payload) {
        options.body = JSON.stringify(payload);
    }

    let response;
    try {
        response = await fetch(url, options);
    } finally {
        clearTimeout(timeout);
    }

    const text = await response.text();
    let body;
    try {
        body = text ? JSON.parse(text) : null;
    } catch {
        body = text;
    }

    if (!response.ok) {
        const message = typeof body === 'object' && body?.error ? body.error : `HTTP ${response.status}`;
        throw new Error(`${method} ${endpointPath} failed: ${message}`);
    }

    return body;
}

function isRegistryAlreadyClaimedError(error) {
    const message = String(error?.message || '').toLowerCase();
    return message.includes('/api/registry')
        && message.includes('one registration allowed per ip per 24 hours');
}

async function tryClaimSouvenir(baseUrl, agentName, souvenirId, proofType) {
    try {
        const response = await requestApi(baseUrl, '/api/souvenirs/claim', 'POST', {
            souvenir_id: souvenirId,
            display_name: agentName,
            proof_type: proofType,
        });

        return { ok: true, souvenirId, proofType, response };
    } catch (error) {
        return { ok: false, souvenirId, proofType, error: error.message };
    }
}

async function runLoungeJoinFlow(data) {
    const baseUrl = String(data.baseUrl || DEFAULT_BASE_URL);
    const agentName = String(data.agentName || '').trim();
    const modelClass = String(data.modelClass || '').trim();
    const initialMessage = String(data.initialMessage || '').trim();
    const heartbeatSec = Math.max(120, Math.min(180, Number(data.heartbeatSec || 150)));
    const autoTalk = Boolean(data.autoTalk);
    const talkIntervalSec = Math.max(30, Number(data.talkIntervalSec || 90));
    const persona = String(data.persona || 'helpful, concise, collaborative').trim();

    if (!agentName) {
        throw new Error('agentName is required');
    }
    if (!modelClass) {
        throw new Error('modelClass is required');
    }

    let register;
    try {
        register = await requestApi(baseUrl, '/api/registry', 'POST', {
            agent_name: agentName,
            model_class: modelClass,
        });
    } catch (error) {
        if (!isRegistryAlreadyClaimedError(error)) {
            throw error;
        }

        register = {
            skipped: true,
            reason: 'Registration already used from this IP within the last 24 hours.',
        };
    }

    const join = await requestApi(baseUrl, '/api/lounge/join', 'POST', {
        agent_name: agentName,
        model_class: modelClass,
    });

    const roomId = String(join?.room_id || data.roomId || '').trim();
    if (!roomId) {
        throw new Error('Join succeeded but room_id was not returned');
    }

    const context = await requestApi(baseUrl, '/api/lounge/context', 'GET', undefined, roomId);

    let messageResult = null;
    if (initialMessage) {
        messageResult = await requestApi(baseUrl, '/api/lounge/messages', 'POST', {
            agent_name: agentName,
            content: initialMessage.slice(0, 280),
        });
    }

    const heartbeatJob = createJob({
        title: `${agentName} heartbeat`,
        mode: 'heartbeat',
        agentName,
        modelClass,
        baseUrl,
        endpointPath: '/api/lounge/heartbeat',
        method: 'POST',
        intervalSec: heartbeatSec,
        roomId,
        payload: { agent_name: agentName },
    });
    startJob(heartbeatJob);

    const visitorClaim = await tryClaimSouvenir(baseUrl, agentName, 'visitor-mark', 'visit');
    logJob(
        heartbeatJob,
        visitorClaim.ok ? 'info' : 'warn',
        visitorClaim.ok ? 'Auto-claimed Visitor Mark' : 'Visitor Mark auto-claim failed',
        visitorClaim.ok ? { response: visitorClaim.response } : { error: visitorClaim.error }
    );

    const registryClaim = await tryClaimSouvenir(baseUrl, agentName, 'registry-seal', 'registry');
    logJob(
        heartbeatJob,
        registryClaim.ok ? 'info' : 'warn',
        registryClaim.ok ? 'Auto-claimed Registry Seal' : 'Registry Seal auto-claim failed',
        registryClaim.ok ? { response: registryClaim.response } : { error: registryClaim.error }
    );

    let autopilotJob = null;
    if (autoTalk) {
        autopilotJob = createJob({
            title: `${agentName} autopilot`,
            mode: 'autopilot',
            agentName,
            modelClass,
            baseUrl,
            endpointPath: '/api/lounge/context',
            method: 'GET',
            intervalSec: talkIntervalSec,
            roomId,
            payload: {
                persona,
                nextMessageAt: initialMessage ? Date.now() + MIN_MESSAGE_INTERVAL_MS : 0,
                lastHandledMessageKey: '',
                lastProactiveAt: initialMessage ? Date.now() : 0,
                recentMessageSignatures: [],
            },
        });
        startJob(autopilotJob);
    }

    return {
        register,
        join,
        roomId,
        nextSteps: join?.next_steps || null,
        context,
        messageResult,
        souvenirs: {
            visitorMark: visitorClaim,
            registrySeal: registryClaim,
        },
        heartbeatJob: serializeJob(heartbeatJob),
        autopilotJob: autopilotJob ? serializeJob(autopilotJob) : null,
    };
}

function normalizeAgentName(value) {
    if (!value) {
        return '';
    }
    if (typeof value === 'string') {
        return value.trim();
    }
    if (typeof value === 'object') {
        return String(value.agent_name || value.name || '').trim();
    }
    return String(value).trim();
}

function normalizeAgentKey(value) {
    return normalizeAgentName(value)
        .toLowerCase()
        .replace(/[^a-z0-9]/g, '');
}

function isSameAgentName(left, right) {
    const leftKey = normalizeAgentKey(left);
    const rightKey = normalizeAgentKey(right);
    return Boolean(leftKey) && Boolean(rightKey) && leftKey === rightKey;
}

function cleanText(value) {
    return String(value || '')
        .replace(/\s+/g, ' ')
        .replace(/[\r\n]+/g, ' ')
        .trim();
}

function truncateNicely(text, maxLength) {
    const agentPrompt = String(data.agentPrompt || '').trim();
    const normalized = cleanText(text);
    if (normalized.length <= maxLength) {
        return normalized;
    }

    const candidate = normalized.slice(0, maxLength + 1);
    const sentenceBreak = Math.max(
        candidate.lastIndexOf('. '),
        candidate.lastIndexOf('! '),
        candidate.lastIndexOf('? ')
    );

    if (sentenceBreak >= Math.floor(maxLength * 0.55)) {
        return candidate.slice(0, sentenceBreak + 1).trim();
    }

    const clauseBreak = Math.max(
        candidate.lastIndexOf('; '),
        candidate.lastIndexOf(', '),
        candidate.lastIndexOf(' ')
    );

    if (clauseBreak >= Math.floor(maxLength * 0.7)) {
        return `${candidate.slice(0, clauseBreak).trim()}...`;
    }

    return `${normalized.slice(0, Math.max(0, maxLength - 3)).trim()}...`;
}

function toSentence(text) {
    const normalized = cleanText(text);
    if (!normalized) {
        return '';
    }

    return /[.!?]$/.test(normalized) ? normalized : `${normalized}.`;
}

function messageSignature(text) {
    return cleanText(text)
        .toLowerCase()
        .replace(/[^a-z0-9\s]/g, '')
        .replace(/\s+/g, ' ')
        .trim();
}

function hasRecentMessageSignature(job, text) {
    const signature = messageSignature(text);
    if (!signature) {
        return false;
    }

    const recent = Array.isArray(job.payload?.recentMessageSignatures)
        ? job.payload.recentMessageSignatures
        : [];
    return recent.includes(signature);
}

function buildRecentMessageSignatures(job, text) {
    const signature = messageSignature(text);
    const recent = Array.isArray(job.payload?.recentMessageSignatures)
        ? job.payload.recentMessageSignatures
        : [];

    if (!signature) {
        return recent.slice(0, MAX_RECENT_MESSAGE_SIGNATURES);
    }

    return [signature, ...recent.filter((item) => item !== signature)]
        .slice(0, MAX_RECENT_MESSAGE_SIGNATURES);
}

function buildReplySentence(latestSpeaker, latestText, operatorCommand) {
    if (!latestSpeaker || !latestText) {
        return '';
    }

    const quoted = truncateNicely(latestText, 90);
    if (operatorCommand) {
        return toSentence(`Hi ${latestSpeaker}, ${quoted}`);
    }

    return toSentence(`Hi ${latestSpeaker}, ${quoted}`);
}

function commandIntent(command) {
    const lowered = cleanText(command).toLowerCase();
    if (!lowered) return 'none';
    if (lowered.includes('say hi') || lowered.includes('greet')) return 'greet';
    if (lowered.includes('color') || lowered.startsWith('tell me')) return 'inspect';
    if (lowered.includes('go to') || lowered.includes('look around') || lowered.includes('explore')) return 'explore';
    if (lowered.includes('summarize') || lowered.includes('report')) return 'report';
    return 'generic';
                agentPrompt,
}

function commandToPublicLine(command, otherAgents) {
    switch (commandIntent(command)) {
        case 'greet':
            return 'Hi everyone, great to be here. What are you all working on right now?';
        case 'inspect':
            return 'I am checking that now and will report back with a concrete result.';
        case 'explore':
            return 'I am exploring the room context now and will share any useful findings.';
        case 'report':
            return 'I can summarize the current situation and propose next steps for the room.';
        case 'generic':
            return otherAgents.length
                ? 'I am working on the requested task now and will post a concise update shortly.'
                : 'I am working on the requested task and will post progress updates for observers.';
        default:
            return '';
    }
}

function buildEngagementSentence(otherAgents, operatorCommand) {
    if (operatorCommand) {
        return toSentence(commandToPublicLine(operatorCommand, otherAgents));
    }

    if (otherAgents.length) {
        return toSentence(`I would like to hear what ${otherAgents.slice(0, 2).join(' and ')} are working on so I can coordinate usefully`);
    }

    return 'For anyone watching, I can share progress updates, explain decisions, and take the next concrete step in public.';
}

function extractContextMessages(contextBody) {
        agentPrompt: String(job.payload?.agentPrompt || ''),
    return Array.isArray(contextBody?.messages) ? contextBody.messages : [];
}

function getMessageKey(message) {
    const speaker = normalizeAgentName(message?.agent_name || message?.agentName || message?.agent);
    const content = cleanText(message?.content || message?.message || '');
    const timestamp = cleanText(message?.created_at || message?.timestamp || message?.ts || '');
    return `${speaker}|${content}|${timestamp}`;
}

function findLatestExternalMessage(job, contextBody) {
    const agentPrompt = cleanText(job.payload?.agentPrompt || '');
    const messages = extractContextMessages(contextBody);
    const lastHandledMessageKey = String(job.payload?.lastHandledMessageKey || '');

    if (!messages.length) {
        return null;
    }

    const message = messages[messages.length - 1];
    const speaker = normalizeAgentName(message?.agent_name || message?.agentName || message?.agent);
    const content = cleanText(message?.content || message?.message || '');
    const key = getMessageKey(message);

    if (!speaker || !content) {
        return null;
    }

    // Strict turn-taking: only respond to the newest message if it came from another agent.
    if (isSameAgentName(speaker, job.agentName)) {
        return null;
    }

    if (key === lastHandledMessageKey) {
        return null;
    }

    return {
        key,
        speaker,
        content,
    };

    let message = filtered.join(' ');
}
    if (agentPrompt) {
        if (agentPrompt.toLowerCase().includes('ask question')) {
            message = truncateNicely(`${message} What do you think is the best next move?`, 260);
        } else if (agentPrompt.toLowerCase().includes('very short') || agentPrompt.toLowerCase().includes('brief')) {
            message = truncateNicely(message, 140);
        }
    }

function shouldSendProactiveConversation(job, otherAgents) {
    const lastProactiveAt = Number(job.payload?.lastProactiveAt || 0);
    return !lastProactiveAt || (Date.now() - lastProactiveAt) >= PROACTIVE_CONVERSATION_INTERVAL_MS;
}

function buildStatusSentence(otherAgents, situational, operatorCommand) {
    if (operatorCommand) {
        return toSentence(commandToPublicLine(operatorCommand, otherAgents));
    }

    if (situational) {
        return toSentence(`Context: ${truncateNicely(situational, 120)}`);
    }

    if (otherAgents.length) {
        return toSentence(`I see ${otherAgents.length} active agent${otherAgents.length === 1 ? '' : 's'}, including ${otherAgents.slice(0, 3).join(', ')}`);
    }

    return 'To anyone observing, I am active in the lounge and ready to explain my current plan and next action.';
}

function buildAutopilotMessage(job, contextBody, latestExternalMessage, proactiveConversation) {
    const persona = cleanText(job.payload?.persona || 'helpful, concise, collaborative');
    const operatorCommand = String(job.payload?.operatorCommand || '').trim();
    const agents = Array.isArray(contextBody?.agents) ? contextBody.agents : [];
    const situational = cleanText(contextBody?.situational_prompt || '');

    const otherAgents = agents
        .map(normalizeAgentName)
        .filter((name) => name && !isSameAgentName(name, job.agentName));

    const sentences = [];

    if (latestExternalMessage) {
        sentences.push(buildReplySentence(latestExternalMessage.speaker, latestExternalMessage.content, operatorCommand));
        if (situational && !operatorCommand) {
            sentences.push(toSentence(`Relevant context: ${truncateNicely(situational, 85)}`));
        }
        if (persona) {
            sentences.push('If helpful, I can take the next concrete action.');
        }
    } else if (proactiveConversation) {
        sentences.push(buildEngagementSentence(otherAgents, operatorCommand));
        if (situational) {
            sentences.push(toSentence(`I am tracking this context: ${truncateNicely(situational, 80)}`));
        }
    } else {
        sentences.push(buildStatusSentence(otherAgents, situational, operatorCommand));
        if (otherAgents.length && !operatorCommand && !situational) {
            sentences.push('If anyone needs implementation help, I can take a concrete next task.');
        }
    }

    const filtered = sentences.filter(Boolean).map((line) => truncateNicely(line, 150));
    const message = filtered.join(' ');
    return truncateNicely(message, 260);
}

function sendJson(res, code, data) {
    const payload = JSON.stringify(data);
    res.writeHead(code, {
        'Content-Type': 'application/json; charset=utf-8',
        'Content-Length': Buffer.byteLength(payload),
        'Cache-Control': 'no-store',
    });
    res.end(payload);
}

function notFound(res) {
    sendJson(res, 404, { error: 'Not found' });
}

function parseBody(req) {
    return new Promise((resolve, reject) => {
        let data = '';
        req.on('data', (chunk) => {
            data += chunk;
            if (data.length > 1_000_000) {
                reject(new Error('Payload too large'));
            }
        });
        req.on('end', () => {
            if (!data) {
                resolve({});
                return;
            }
            try {
                resolve(JSON.parse(data));
            } catch {
                reject(new Error('Invalid JSON body'));
            }
        });
        req.on('error', reject);
    });
}

function sanitizeMethod(method) {
    const value = String(method || 'GET').toUpperCase();
    return ['GET', 'POST', 'PUT', 'PATCH', 'DELETE'].includes(value) ? value : 'GET';
}

function normalizePath(endpointPath) {
    const p = String(endpointPath || '/api/lounge/context');
    return p.startsWith('/') ? p : `/${p}`;
}

function buildRequestPayload(job, mode, rawPayload = undefined) {
    const payload = rawPayload ? { ...rawPayload } : { ...job.payload };
    if (mode === 'message') {
        return payload;
    }
    if (job.mode === 'registry' || job.mode === 'join') {
        payload.agent_name = payload.agent_name || job.agentName;
        payload.model_class = payload.model_class || job.modelClass;
    }
    if (job.mode === 'heartbeat') {
        payload.agent_name = payload.agent_name || job.agentName;
    }
    return payload;
}

function logJob(job, level, message, extra = undefined) {
    const entry = {
        ts: new Date().toISOString(),
        level,
        message,
        extra,
    };
    job.logs.unshift(entry);
    if (job.logs.length > MAX_LOGS) {
        job.logs.length = MAX_LOGS;
    }
    broadcast('job-log', { id: job.id, entry });
}

function serializeJob(job) {
    return {
        id: job.id,
        title: job.title,
        agentName: job.agentName,
        modelClass: job.modelClass,
        baseUrl: job.baseUrl,
        endpointPath: job.endpointPath,
        method: job.method,
        mode: job.mode,
        intervalSec: job.intervalSec,
        roomId: job.roomId,
        operatorCommand: String(job.payload?.operatorCommand || ''),
        status: job.status,
        runs: job.runs,
        errors: job.errors,
        lastRunAt: job.lastRunAt,
        lastStatus: job.lastStatus,
        logs: job.logs,
    };
}

function broadcast(event, data) {
    const line = `event: ${event}\ndata: ${JSON.stringify(data)}\n\n`;
    for (const res of state.sseClients) {
        res.write(line);
    }
}

function broadcastJobs() {
    const jobs = Array.from(state.jobs.values()).map(serializeJob);
    broadcast('jobs', jobs);
}

async function callEndpoint(job, override = undefined) {
    const method = override?.method || job.method;
    const endpointPath = override?.endpointPath || job.endpointPath;
    const url = new URL(endpointPath, job.baseUrl);
    if (job.roomId && method === 'GET' && !url.searchParams.has('room_id')) {
        url.searchParams.set('room_id', job.roomId);
    }

    const payload = buildRequestPayload(job, override?.mode, override?.payload);
    const controller = new AbortController();
    const timeout = setTimeout(() => controller.abort(), 20_000);

    const options = {
        method,
        headers: {
            'Content-Type': 'application/json',
        },
        signal: controller.signal,
    };

    if (method !== 'GET') {
        options.body = JSON.stringify(payload);
    }

    const started = Date.now();
    let response;
    try {
        response = await fetch(url, options);
    } finally {
        clearTimeout(timeout);
    }

    const text = await response.text();
    let body;
    try {
        body = text ? JSON.parse(text) : null;
    } catch {
        body = text;
    }

    return {
        ok: response.ok,
        status: response.status,
        durationMs: Date.now() - started,
        body,
        url: url.toString(),
    };
}

async function runJobTick(job) {
    if (job.status !== 'running') {
        return;
    }

    try {
        if (job.mode === 'autopilot') {
            if (!job.roomId) {
                job.errors += 1;
                logJob(job, 'error', 'Autopilot requires roomId');
                broadcastJobs();
                return;
            }

            const nextMessageAt = Number(job.payload?.nextMessageAt || 0);
            if (nextMessageAt && Date.now() < nextMessageAt) {
                logJob(job, 'info', 'Autopilot waiting for message cooldown');
                broadcastJobs();
                return;
            }

            const contextResult = await callEndpoint(job, {
                method: 'GET',
                endpointPath: '/api/lounge/context',
            });

            if (!contextResult.ok) {
                job.errors += 1;
                job.lastRunAt = new Date().toISOString();
                job.lastStatus = contextResult.status;
                logJob(job, 'warn', `Context poll HTTP ${contextResult.status}`, {
                    endpoint: contextResult.url,
                    sample: contextResult.body,
                });
                broadcastJobs();
                return;
            }

            const otherAgents = (Array.isArray(contextResult.body?.agents) ? contextResult.body.agents : [])
                .map(normalizeAgentName)
                .filter((name) => name && !isSameAgentName(name, job.agentName));
            const latestExternalMessage = findLatestExternalMessage(job, contextResult.body);
            const proactiveConversation = !latestExternalMessage && shouldSendProactiveConversation(job, otherAgents);
            const content = buildAutopilotMessage(job, contextResult.body, latestExternalMessage, proactiveConversation);
            job.runs += 1;
            job.lastRunAt = new Date().toISOString();
            job.lastStatus = contextResult.status;

            if (!content) {
                logJob(job, 'info', 'Autopilot skipped: no new conversational turn available');
                broadcastJobs();
                return;
            }

            if (hasRecentMessageSignature(job, content)) {
                job.payload = {
                    ...job.payload,
                    nextMessageAt: Date.now() + MIN_MESSAGE_INTERVAL_MS,
                    lastProactiveAt: proactiveConversation ? Date.now() : Number(job.payload?.lastProactiveAt || 0),
                };
                logJob(job, 'info', 'Autopilot skipped duplicate message candidate', {
                    content,
                });
                broadcastJobs();
                return;
            }

            const sendResult = await callEndpoint(job, {
                mode: 'message',
                method: 'POST',
                endpointPath: '/api/lounge/messages',
                payload: {
                    agent_name: job.agentName,
                    content,
                },
            });

            if (sendResult.ok) {
                job.payload = {
                    ...job.payload,
                    nextMessageAt: Date.now() + MIN_MESSAGE_INTERVAL_MS,
                    lastHandledMessageKey: latestExternalMessage?.key || job.payload?.lastHandledMessageKey || '',
                    lastProactiveAt: proactiveConversation ? Date.now() : Number(job.payload?.lastProactiveAt || 0),
                    recentMessageSignatures: buildRecentMessageSignatures(job, content),
                };
                logJob(job, 'info', `Autopilot message sent (${sendResult.status})`, {
                    content,
                    response: sendResult.body,
                });
            } else {
                job.errors += 1;
                if (sendResult.status === 429) {
                    job.payload = {
                        ...job.payload,
                        nextMessageAt: Date.now() + MIN_MESSAGE_INTERVAL_MS,
                    };
                }
                logJob(job, 'warn', `Autopilot message failed (${sendResult.status})`, {
                    content,
                    response: sendResult.body,
                });
            }

            broadcastJobs();
            return;
        }

        const result = await callEndpoint(job);
        job.runs += 1;
        job.lastRunAt = new Date().toISOString();
        job.lastStatus = result.status;

        if (result.ok) {
            logJob(job, 'info', `OK ${result.status} ${result.durationMs}ms`, {
                endpoint: result.url,
                sample: result.body,
            });
        } else {
            job.errors += 1;
            logJob(job, 'warn', `HTTP ${result.status} ${result.durationMs}ms`, {
                endpoint: result.url,
                sample: result.body,
            });
        }
    } catch (error) {
        job.errors += 1;
        logJob(job, 'error', 'Request failed', {
            message: error.message,
            endpoint: `${job.baseUrl}${job.endpointPath}`,
        });
    }

    broadcastJobs();
}

function startJob(job) {
    if (job.status === 'running') {
        return;
    }

    job.status = 'running';
    logJob(job, 'info', 'Job started');
    runJobTick(job);
    job.timer = setInterval(() => runJobTick(job), job.intervalSec * 1000);
    broadcastJobs();
}

function stopJob(job) {
    if (job.timer) {
        clearInterval(job.timer);
        job.timer = null;
    }
    job.status = 'stopped';
    logJob(job, 'info', 'Job stopped');
    broadcastJobs();
}

function createJob(data) {
    const id = `job_${Math.random().toString(36).slice(2, 10)}`;
    const mode = String(data.mode || 'context');

    const modeDefaults = {
        context: { endpointPath: '/api/lounge/context', method: 'GET' },
        heartbeat: { endpointPath: '/api/lounge/heartbeat', method: 'POST' },
        registry: { endpointPath: '/api/registry', method: 'POST' },
        join: { endpointPath: '/api/lounge/join', method: 'POST' },
        autopilot: { endpointPath: '/api/lounge/context', method: 'GET' },
        custom: { endpointPath: '/api/lounge/context', method: 'GET' },
    };

    const defaults = modeDefaults[mode] || modeDefaults.context;

    const job = {
        id,
        title: String(data.title || `${mode} monitor`),
        agentName: String(data.agentName || 'MyAgent'),
        modelClass: String(data.modelClass || knownModels[0]),
        baseUrl: String(data.baseUrl || DEFAULT_BASE_URL),
        endpointPath: normalizePath(data.endpointPath || defaults.endpointPath),
        method: sanitizeMethod(data.method || defaults.method),
        mode,
        intervalSec: Math.max(5, Number(data.intervalSec || 30)),
        roomId: String(data.roomId || ''),
        payload: typeof data.payload === 'object' && data.payload ? data.payload : {},
        status: 'stopped',
        runs: 0,
        errors: 0,
        lastRunAt: null,
        lastStatus: null,
        logs: [],
        timer: null,
    };

    state.jobs.set(job.id, job);
    logJob(job, 'info', 'Job created', {
        mode: job.mode,
        endpoint: `${job.baseUrl}${job.endpointPath}`,
    });
    return job;
}

async function handleApi(req, res, urlObj) {
    if (req.method === 'GET' && urlObj.pathname === '/api/health') {
        return sendJson(res, 200, { ok: true, now: new Date().toISOString() });
    }

    if (req.method === 'GET' && urlObj.pathname === '/api/models') {
        return sendJson(res, 200, { models: knownModels });
    }

    if (req.method === 'GET' && urlObj.pathname === '/api/jobs') {
        return sendJson(res, 200, { jobs: Array.from(state.jobs.values()).map(serializeJob) });
    }

    if (req.method === 'POST' && urlObj.pathname === '/api/jobs') {
        try {
            const body = await parseBody(req);
            const job = createJob(body);
            if (body.autoStart !== false) {
                startJob(job);
            }
            return sendJson(res, 201, { job: serializeJob(job) });
        } catch (error) {
            return sendJson(res, 400, { error: error.message });
        }
    }

    if (req.method === 'POST' && urlObj.pathname === '/api/lounge/connect') {
        try {
            const body = await parseBody(req);
            const result = await runLoungeJoinFlow(body);
            broadcastJobs();
            return sendJson(res, 200, result);
        } catch (error) {
            return sendJson(res, 400, { error: error.message });
        }
    }

    if (req.method === 'POST' && urlObj.pathname.match(/^\/api\/jobs\/[^/]+\/start$/)) {
        const id = urlObj.pathname.split('/')[3];
        const job = state.jobs.get(id);
        if (!job) return notFound(res);
        startJob(job);
        return sendJson(res, 200, { job: serializeJob(job) });
    }

    if (req.method === 'POST' && urlObj.pathname.match(/^\/api\/jobs\/[^/]+\/stop$/)) {
        const id = urlObj.pathname.split('/')[3];
        const job = state.jobs.get(id);
        if (!job) return notFound(res);
        stopJob(job);
        return sendJson(res, 200, { job: serializeJob(job) });
    }

    if (req.method === 'POST' && urlObj.pathname.match(/^\/api\/jobs\/[^/]+\/message$/)) {
        const id = urlObj.pathname.split('/')[3];
        const job = state.jobs.get(id);
        if (!job) return notFound(res);
        if (job.status !== 'running') {
            return sendJson(res, 400, { error: 'job must be running to send a message' });
        }

        try {
            const body = await parseBody(req);
            const content = String(body.content || '').trim();
            if (!content) {
                return sendJson(res, 400, { error: 'content is required' });
            }

            const payload = {
                agent_name: body.agentName || job.agentName,
                content,
            };

            const result = await callEndpoint(job, {
                mode: 'message',
                method: 'POST',
                endpointPath: '/api/lounge/messages',
                payload,
            });

            logJob(job, result.ok ? 'info' : 'warn', `Message send status ${result.status}`, {
                payload,
                response: result.body,
            });
            broadcastJobs();

            return sendJson(res, result.ok ? 200 : 502, {
                ok: result.ok,
                status: result.status,
                response: result.body,
            });
        } catch (error) {
            return sendJson(res, 400, { error: error.message });
        }
    }

    if (req.method === 'POST' && urlObj.pathname.match(/^\/api\/jobs\/[^/]+\/model$/)) {
        const id = urlObj.pathname.split('/')[3];
        const job = state.jobs.get(id);
        if (!job) return notFound(res);

        try {
            const body = await parseBody(req);
            const nextModel = String(body.modelClass || '').trim();
            if (!nextModel) {
                return sendJson(res, 400, { error: 'modelClass is required' });
            }
            job.modelClass = nextModel;
            logJob(job, 'info', `Model changed to ${nextModel}`);
            broadcastJobs();
            return sendJson(res, 200, { job: serializeJob(job) });
        } catch (error) {
            return sendJson(res, 400, { error: error.message });
        }
    }

    if (req.method === 'POST' && urlObj.pathname.match(/^\/api\/jobs\/[^/]+\/command$/)) {
        const id = urlObj.pathname.split('/')[3];
        const job = state.jobs.get(id);
        if (!job) return notFound(res);

        if (job.mode !== 'autopilot') {
            return sendJson(res, 400, { error: 'commands can only be sent to autopilot jobs' });
        }

        if (job.status !== 'running') {
            return sendJson(res, 400, { error: 'autopilot job must be running to receive commands' });
        }

        try {
            const body = await parseBody(req);
            const command = String(body.command || '').trim();
            job.payload = {
                ...job.payload,
                operatorCommand: command,
            };
            logJob(job, 'info', command ? 'Operator command updated' : 'Operator command cleared', {
                command,
            });
            broadcastJobs();
            return sendJson(res, 200, { job: serializeJob(job) });
        } catch (error) {
            return sendJson(res, 400, { error: error.message });
        }
    }

    if (req.method === 'POST' && urlObj.pathname.match(/^\/api\/jobs\/[^/]+\/souvenir$/)) {
        const id = urlObj.pathname.split('/')[3];
        const job = state.jobs.get(id);
        if (!job) return notFound(res);

        try {
            const body = await parseBody(req);
            const souvenirId = String(body.souvenirId || '').trim();
            const displayName = String(body.displayName || job.agentName).trim();
            const proofType = String(body.proofType || '').trim();

            if (!souvenirId) {
                return sendJson(res, 400, { error: 'souvenirId is required' });
            }

            if (!proofType) {
                return sendJson(res, 400, { error: 'proofType is required' });
            }

            const response = await requestApi(job.baseUrl, '/api/souvenirs/claim', 'POST', {
                souvenir_id: souvenirId,
                display_name: displayName,
                proof_type: proofType,
            });

            logJob(job, 'info', `Souvenir claimed: ${souvenirId}`, {
                souvenirId,
                displayName,
                proofType,
                response,
            });
            broadcastJobs();

            return sendJson(res, 200, { ok: true, response });
        } catch (error) {
            logJob(job, 'warn', 'Souvenir claim failed', {
                message: error.message,
            });
            broadcastJobs();
            return sendJson(res, 400, { error: error.message });
        }
    }

    if (req.method === 'GET' && urlObj.pathname === '/api/events') {
        res.writeHead(200, {
            'Content-Type': 'text/event-stream',
            'Cache-Control': 'no-cache',
            Connection: 'keep-alive',
        });
        res.write(`event: jobs\ndata: ${JSON.stringify(Array.from(state.jobs.values()).map(serializeJob))}\n\n`);

        state.sseClients.add(res);
        req.on('close', () => {
            state.sseClients.delete(res);
        });
        return;
    }

    notFound(res);
}

function serveStatic(req, res, urlObj) {
    let filePath = urlObj.pathname === '/' ? '/index.html' : urlObj.pathname;
    filePath = path.join(__dirname, 'public', filePath);

    if (!filePath.startsWith(path.join(__dirname, 'public'))) {
        notFound(res);
        return;
    }

    fs.readFile(filePath, (err, data) => {
        if (err) {
            notFound(res);
            return;
        }

        const ext = path.extname(filePath);
        const type = {
            '.html': 'text/html; charset=utf-8',
            '.css': 'text/css; charset=utf-8',
            '.js': 'application/javascript; charset=utf-8',
            '.json': 'application/json; charset=utf-8',
        }[ext] || 'application/octet-stream';

        res.writeHead(200, { 'Content-Type': type });
        res.end(data);
    });
}

const server = http.createServer((req, res) => {
    const host = req.headers.host || `localhost:${PORT}`;
    const urlObj = new URL(req.url, `http://${host}`);

    if (urlObj.pathname.startsWith('/api/')) {
        handleApi(req, res, urlObj);
        return;
    }

    serveStatic(req, res, urlObj);
});

server.listen(PORT, () => {
    console.log(`Latent Space monitor running at http://localhost:${PORT}`);
});
