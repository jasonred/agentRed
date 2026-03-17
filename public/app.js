const jobsListEl = document.getElementById('jobsList');
const healthEl = document.getElementById('health');
const joinFlowForm = document.getElementById('joinFlowForm');
const joinFlowErrorEl = document.getElementById('joinFlowError');
const modelClassSelectEl = document.getElementById('modelClassSelect');
const template = document.getElementById('jobCardTemplate');

let jobs = [];
let knownModels = [];

function sortByTimestampDesc(items) {
    return [...items].sort((left, right) => {
        const leftTime = new Date(left.ts || 0).getTime();
        const rightTime = new Date(right.ts || 0).getTime();
        return rightTime - leftTime;
    });
}

function buildAgentGroups(jobList) {
    const groups = new Map();

    for (const job of jobList) {
        const key = `${job.agentName}::${job.roomId || ''}::${job.baseUrl}`;
        if (!groups.has(key)) {
            groups.set(key, {
                key,
                agentName: job.agentName,
                roomId: job.roomId,
                baseUrl: job.baseUrl,
                modelClass: job.modelClass,
                jobs: [],
                logs: [],
            });
        }

        const group = groups.get(key);
        group.jobs.push(job);
        group.logs.push(...job.logs);
        if (job.mode === 'autopilot') {
            group.modelClass = job.modelClass;
        }
    }

    return Array.from(groups.values()).map((group) => {
        const heartbeatJob = group.jobs.find((job) => job.mode === 'heartbeat') || null;
        const autopilotJob = group.jobs.find((job) => job.mode === 'autopilot') || null;
        const runningJobs = group.jobs.filter((job) => job.status === 'running');
        const primaryJob = autopilotJob || heartbeatJob || group.jobs[0];

        return {
            ...group,
            primaryJob,
            heartbeatJob,
            autopilotJob,
            runningJobs,
            operatorCommand: String(autopilotJob?.operatorCommand || ''),
            agentPrompt: String(autopilotJob?.agentPrompt || ''),
            status: runningJobs.length ? 'running' : 'stopped',
            totalRuns: group.jobs.reduce((sum, job) => sum + (job.runs || 0), 0),
            totalErrors: group.jobs.reduce((sum, job) => sum + (job.errors || 0), 0),
            lastStatus: primaryJob?.lastStatus ?? null,
            logs: sortByTimestampDesc(group.logs).slice(0, 10),
        };
    });
}

async function updateAgentModel(group, modelClass) {
    await Promise.all(group.jobs.map((job) => {
        return api(`/api/jobs/${job.id}/model`, {
            method: 'POST',
            body: JSON.stringify({ modelClass }),
        });
    }));
}

async function startAgent(group) {
    await Promise.all(group.jobs.map((job) => {
        return api(`/api/jobs/${job.id}/start`, { method: 'POST' });
    }));
}

async function stopAgent(group) {
    await Promise.all(group.jobs.map((job) => {
        return api(`/api/jobs/${job.id}/stop`, { method: 'POST' });
    }));
}

async function sendAgentMessage(group, content) {
    const runningJob = group.runningJobs[0] || group.primaryJob;
    if (!runningJob) {
        throw new Error('No job available for this agent');
    }

    return api(`/api/jobs/${runningJob.id}/message`, {
        method: 'POST',
        body: JSON.stringify({ content, agentName: group.agentName }),
    });
}

async function sendAgentCommand(group, command) {
    if (!group.autopilotJob) {
        throw new Error('Autopilot must be enabled to receive commands');
    }

    if (group.autopilotJob.status !== 'running') {
        throw new Error('Autopilot must be running to receive commands');
    }

    return api(`/api/jobs/${group.autopilotJob.id}/command`, {
        method: 'POST',
        body: JSON.stringify({ command }),
    });
}

async function updateAgentPrompt(group, prompt) {
    if (!group.autopilotJob) {
        throw new Error('Autopilot must be enabled to update prompt');
    }

    return api(`/api/jobs/${group.autopilotJob.id}/prompt`, {
        method: 'POST',
        body: JSON.stringify({ prompt }),
    });
}

async function api(path, options = {}) {
    const res = await fetch(path, {
        headers: { 'Content-Type': 'application/json' },
        ...options,
    });

    const data = await res.json().catch(() => ({}));
    if (!res.ok) {
        throw new Error(data.error || `HTTP ${res.status}`);
    }
    return data;
}

function notify(message) {
    healthEl.textContent = message;
}

function fillModelSelect(models) {
    knownModels = models;

    if (!modelClassSelectEl) {
        return;
    }

    modelClassSelectEl.innerHTML = '';

    for (const model of knownModels) {
        const opt = document.createElement('option');
        opt.value = model;
        opt.textContent = model;
        modelClassSelectEl.appendChild(opt);
    }

    const preferredZeroCost = ['GPT-5 mini', 'GPT-4.1', 'GPT-4o'];
    const bestDefault = preferredZeroCost.find((name) => knownModels.includes(name)) || knownModels[0] || '';
    modelClassSelectEl.value = bestDefault;
}

function setFieldError(field, hasError) {
    if (!field) {
        return;
    }
    field.classList.toggle('input-error', hasError);
    if (hasError) {
        field.setAttribute('aria-invalid', 'true');
    } else {
        field.removeAttribute('aria-invalid');
    }
}

function showJoinFlowError(message) {
    if (joinFlowErrorEl) {
        joinFlowErrorEl.textContent = message || '';
    }
}

function formatLogDetails(entry) {
    const extra = entry?.extra || {};
    const details = [];

    const content = extra.content || extra?.payload?.content;
    if (content) {
        details.push(`message="${content}"`);
    }

    if (extra.command) {
        details.push(`command="${extra.command}"`);
    }

    if (extra.souvenirId) {
        details.push(`souvenir=${extra.souvenirId}`);
    }

    if (extra.endpoint && !content) {
        details.push(`endpoint=${extra.endpoint}`);
    }

    if (extra.message && !content && !extra.command) {
        details.push(`detail="${extra.message}"`);
    }

    return details.length ? ` | ${details.join(' | ')}` : '';
}

function formatLogEntry(entry) {
    const time = new Date(entry.ts).toLocaleTimeString();
    return `[${time}] ${entry.level.toUpperCase()} ${entry.message}${formatLogDetails(entry)}`;
}

function validateJoinFlowForm() {
    const agentName = joinFlowForm.agentName.value.trim();
    const modelClass = joinFlowForm.modelClass.value.trim();
    const heartbeatSec = Number(joinFlowForm.heartbeatSec.value);
    const talkIntervalSec = Number(joinFlowForm.talkIntervalSec.value);
    const autoTalk = joinFlowForm.autoTalk.checked;

    setFieldError(joinFlowForm.agentName, false);
    setFieldError(joinFlowForm.modelClass, false);
    setFieldError(joinFlowForm.baseUrl, false);
    setFieldError(joinFlowForm.heartbeatSec, false);
    setFieldError(joinFlowForm.talkIntervalSec, false);
    showJoinFlowError('');

    if (!agentName) {
        setFieldError(joinFlowForm.agentName, true);
        showJoinFlowError('Agent name is required.');
        return false;
    }

    if (!modelClass) {
        setFieldError(joinFlowForm.modelClass, true);
        showJoinFlowError('Model class is required.');
        return false;
    }

    if (Number.isNaN(heartbeatSec) || heartbeatSec < 120 || heartbeatSec > 180) {
        setFieldError(joinFlowForm.heartbeatSec, true);
        showJoinFlowError('Heartbeat interval must be between 120 and 180 seconds.');
        return false;
    }

    if (autoTalk && (Number.isNaN(talkIntervalSec) || talkIntervalSec < 30)) {
        setFieldError(joinFlowForm.talkIntervalSec, true);
        showJoinFlowError('Autopilot interval must be at least 30 seconds.');
        return false;
    }

    try {
        // Validate URL format early for cleaner errors.
        new URL(joinFlowForm.baseUrl.value.trim());
    } catch {
        setFieldError(joinFlowForm.baseUrl, true);
        showJoinFlowError('Base URL must be a valid URL.');
        return false;
    }

    return true;
}

function renderJobs() {
    jobsListEl.innerHTML = '';

    const agentGroups = buildAgentGroups(jobs);

    if (!agentGroups.length) {
        const empty = document.createElement('p');
        empty.className = 'meta';
        empty.textContent = 'No agents are running yet. Start one from the panel on the left.';
        jobsListEl.appendChild(empty);
        return;
    }

    for (const group of agentGroups) {
        const node = template.content.cloneNode(true);

        node.querySelector('.job-title').textContent = group.agentName;

        const status = node.querySelector('.status-pill');
        status.textContent = group.status;
        status.classList.add(group.status);

        node.querySelector('.meta').textContent = `Model: ${group.modelClass} | Runs: ${group.totalRuns} | Errors: ${group.totalErrors} | Last status: ${group.lastStatus ?? 'n/a'}`;
        node.querySelector('.endpoint').textContent = `Room: ${group.roomId || 'n/a'} | Heartbeat: ${group.heartbeatJob?.status || 'off'} | Autopilot: ${group.autopilotJob?.status || 'off'}${group.operatorCommand ? ` | Command: ${group.operatorCommand}` : ''}`;

        const picker = node.querySelector('.model-picker');
        for (const model of knownModels) {
            const opt = document.createElement('option');
            opt.value = model;
            opt.textContent = model;
            picker.appendChild(opt);
        }

        if (!knownModels.includes(group.modelClass)) {
            const opt = document.createElement('option');
            opt.value = group.modelClass;
            opt.textContent = `${group.modelClass} (custom)`;
            picker.appendChild(opt);
        }
        picker.value = group.modelClass;

        node.querySelector('.change-model').addEventListener('click', async () => {
            try {
                await updateAgentModel(group, picker.value);
                notify(`Model updated: ${picker.value}`);
            } catch (error) {
                notify(`Model update failed: ${error.message}`);
            }
        });

        const startButton = node.querySelector('.start');
        const stopButton = node.querySelector('.stop');

        if (group.status === 'running') {
            startButton.hidden = true;
        } else {
            stopButton.hidden = true;
        }

        startButton.addEventListener('click', async () => {
            try {
                await startAgent(group);
                notify(`Started ${group.agentName}`);
            } catch (error) {
                notify(`Start failed: ${error.message}`);
            }
        });

        stopButton.addEventListener('click', async () => {
            try {
                await stopAgent(group);
                notify(`Stopped ${group.agentName}`);
            } catch (error) {
                notify(`Stop failed: ${error.message}`);
            }
        });

        const msgInput = node.querySelector('.message-input');
        const commandInput = node.querySelector('.command-input');
        const sendCommandButton = node.querySelector('.send-command');
        const promptInput = node.querySelector('.prompt-input');
        const updatePromptButton = node.querySelector('.update-prompt');
        node.querySelector('.send-message').addEventListener('click', async () => {
            const content = msgInput.value.trim();
            if (!content) {
                notify('Message cannot be empty');
                return;
            }
            try {
                await sendAgentMessage(group, content);
                msgInput.value = '';
                notify(`Message sent as ${group.agentName}`);
            } catch (error) {
                notify(`Send failed: ${error.message}`);
            }
        });

        if (group.status !== 'running') {
            msgInput.disabled = true;
            node.querySelector('.send-message').disabled = true;
        }

        sendCommandButton.addEventListener('click', async () => {
            const command = commandInput.value.trim();
            commandInput.value = '';
            try {
                await sendAgentCommand(group, command);
                notify(command ? `Command sent to ${group.agentName}` : `Command cleared for ${group.agentName}`);
            } catch (error) {
                // Restore text when send fails so user can retry.
                commandInput.value = command;
                notify(`Command failed: ${error.message}`);
            }
        });

        updatePromptButton.addEventListener('click', async () => {
            const prompt = promptInput.value.trim();
            try {
                await updateAgentPrompt(group, prompt);
                notify(prompt ? `Prompt updated for ${group.agentName}` : `Prompt cleared for ${group.agentName}`);
            } catch (error) {
                notify(`Prompt update failed: ${error.message}`);
            }
        });

        if (!group.autopilotJob) {
            commandInput.disabled = true;
            sendCommandButton.disabled = true;
            commandInput.placeholder = 'Enable autopilot to send commands';
            promptInput.disabled = true;
            updatePromptButton.disabled = true;
            promptInput.placeholder = 'Enable autopilot to update prompt';
        } else {
            promptInput.value = group.agentPrompt;
        }

        const logs = node.querySelector('.log-box');
        const lines = group.logs.map((entry) => formatLogEntry(entry));
        logs.textContent = lines.join('\n') || 'No logs yet.';

        jobsListEl.appendChild(node);
    }
}

function bindForm() {
    // Kept for backward compatibility; manual job creation was intentionally removed from the UI.
}

function bindJoinFlowForm() {
    if (!joinFlowForm) {
        return;
    }

    joinFlowForm.addEventListener('submit', async (event) => {
        event.preventDefault();

        if (!validateJoinFlowForm()) {
            return;
        }

        const body = {
            agentName: joinFlowForm.agentName.value.trim(),
            modelClass: joinFlowForm.modelClass.value.trim(),
            baseUrl: joinFlowForm.baseUrl.value.trim(),
            heartbeatSec: Number(joinFlowForm.heartbeatSec.value),
            initialMessage: joinFlowForm.initialMessage.value.trim(),
            autoTalk: joinFlowForm.autoTalk.checked,
            talkIntervalSec: Number(joinFlowForm.talkIntervalSec.value),
            persona: joinFlowForm.persona.value.trim(),
            agentPrompt: joinFlowForm.agentPrompt.value.trim(),
        };

        try {
            const result = await api('/api/lounge/connect', {
                method: 'POST',
                body: JSON.stringify(body),
            });

            const talkStatus = result.autopilotJob ? 'Autopilot started.' : 'Autopilot disabled.';
            showJoinFlowError('');
            notify(`Joined room ${result.roomId}. Heartbeat started. ${talkStatus}`);
        } catch (error) {
            showJoinFlowError(error.message);
            notify(`Join flow failed: ${error.message}`);
        }
    });
}

function connectEvents() {
    const source = new EventSource('/api/events');

    source.addEventListener('open', () => {
        notify('Live stream connected');
    });

    source.addEventListener('error', () => {
        notify('Reconnecting stream...');
    });

    source.addEventListener('jobs', (event) => {
        jobs = JSON.parse(event.data);
        renderJobs();
    });

    source.addEventListener('job-log', () => {
        // Jobs payload refreshes frequently; log events are primarily for future fine-grained updates.
    });
}

async function init() {
    try {
        const [modelsData, jobsData] = await Promise.all([
            api('/api/models'),
            api('/api/jobs'),
        ]);

        fillModelSelect(modelsData.models || []);
        jobs = jobsData.jobs || [];
        renderJobs();
        bindJoinFlowForm();
        connectEvents();
    } catch (error) {
        notify(`Init failed: ${error.message}`);
    }
}

init();
