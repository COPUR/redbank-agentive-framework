/* RedBank Console — HITL approvals, observation and the workflow explorer.
   Plain browser JavaScript, no build step, no dependencies. Every value that comes from
   the API lands in the DOM through textContent (never innerHTML), state-changing calls
   carry the same-origin header the backend requires, and the page never holds a token. */
'use strict';
(() => {
    // ------------------------------------------------------------------ helpers
    const $ = (selector, root = document) => root.querySelector(selector);
    const SVG_NS = 'http://www.w3.org/2000/svg';

    /** h('div', { class: 'x', onclick }, 'text', child) — strings become text nodes. */
    function h(tag, attrs, ...children) {
        const element = document.createElement(tag);
        applyAttrs(element, attrs);
        append(element, children);
        return element;
    }
    function s(tag, attrs, ...children) {
        const element = document.createElementNS(SVG_NS, tag);
        applyAttrs(element, attrs);
        append(element, children);
        return element;
    }
    function applyAttrs(element, attrs) {
        for (const [key, value] of Object.entries(attrs || {})) {
            if (value === undefined || value === null || value === false) continue;
            if (key.startsWith('on') && typeof value === 'function') element.addEventListener(key.slice(2), value);
            else if (key === 'dataset') Object.assign(element.dataset, value);
            else if (key === 'style' && typeof value === 'object') Object.assign(element.style, value);
            else element.setAttribute(key, value === true ? '' : String(value));
        }
    }
    function append(element, children) {
        for (const child of children.flat(Infinity)) {
            if (child === undefined || child === null || child === false) continue;
            element.append(child instanceof Node ? child : document.createTextNode(String(child)));
        }
    }
    function clear(element) {
        while (element.firstChild) element.removeChild(element.firstChild);
        return element;
    }

    const numberFormat = new Intl.NumberFormat('en-US', { maximumFractionDigits: 0 });
    const decimalFormat = new Intl.NumberFormat('en-US', { maximumFractionDigits: 2 });
    const compactFormat = new Intl.NumberFormat('en-US', { notation: 'compact', maximumFractionDigits: 1 });
    const fmt = {
        int: (n) => numberFormat.format(Math.round(Number(n) || 0)),
        num: (n) => decimalFormat.format(Number(n) || 0),
        compact: (n) => (Math.abs(n) >= 10_000 ? compactFormat.format(n) : numberFormat.format(Math.round(n))),
        usd: (n) => {
            const value = Number(n) || 0;
            const digits = value !== 0 && Math.abs(value) < 1 ? 4 : 2;
            return `$${value.toLocaleString('en-US', { minimumFractionDigits: digits, maximumFractionDigits: digits })}`;
        },
        pct: (ratio) => `${(Math.round((Number(ratio) || 0) * 1000) / 10).toLocaleString('en-US')}%`,
        seconds: (seconds) => {
            if (seconds === undefined || seconds === null || Number.isNaN(seconds)) return '—';
            if (seconds < 1) return `${Math.round(seconds * 1000)} ms`;
            if (seconds < 60) return `${decimalFormat.format(seconds)} s`;
            const minutes = Math.floor(seconds / 60);
            const rest = Math.round(seconds - minutes * 60);
            return minutes < 60 ? `${minutes} min${rest ? ` ${rest} s` : ''}` : `${Math.floor(minutes / 60)} h ${minutes % 60} min`;
        },
        duration: (ms) => (ms === undefined || ms === null ? '—' : fmt.seconds(ms / 1000)),
        ago: (iso) => {
            const t = new Date(iso).getTime();
            if (Number.isNaN(t)) return '—';
            const delta = Math.max(0, Date.now() - t);
            if (delta < 5_000) return 'just now';
            if (delta < 60_000) return `${Math.round(delta / 1000)} s ago`;
            if (delta < 3_600_000) return `${Math.round(delta / 60_000)} min ago`;
            if (delta < 86_400_000) return `${Math.round(delta / 3_600_000)} h ago`;
            return `${Math.round(delta / 86_400_000)} d ago`;
        },
        time: (iso) => {
            const date = new Date(iso);
            return Number.isNaN(date.getTime()) ? '—' : date.toLocaleString(undefined, { dateStyle: 'medium', timeStyle: 'medium' });
        },
        clock: (iso) => {
            const date = new Date(iso);
            return Number.isNaN(date.getTime()) ? '—' : date.toLocaleTimeString(undefined, { hour12: false });
        }
    };

    /** Status → colour role + icon; the label always travels with them. */
    const STATUS = {
        STARTED: { role: 'info', icon: '▶', label: 'Started' },
        COMPLETED: { role: 'good', icon: '✓', label: 'Completed' },
        RUNNING: { role: 'info', icon: '▶', label: 'Running' },
        SUSPENDED: { role: 'warning', icon: '⏸', label: 'Suspended' },
        HALTED: { role: 'serious', icon: '■', label: 'Halted' },
        FAILED: { role: 'critical', icon: '✕', label: 'Failed' }
    };
    const RISK = {
        LOW: { role: 'good', icon: '✓', label: 'Low risk' },
        MEDIUM: { role: 'warning', icon: '△', label: 'Medium risk' },
        HIGH: { role: 'serious', icon: '▲', label: 'High risk' },
        CRITICAL: { role: 'critical', icon: '✖', label: 'Critical risk' }
    };
    const KIND = { 'cab-gate': 'CAB gate', 'grounding-review': 'Design review', 'domain-assignment': 'Domain assignment', approval: 'Approval' };
    const STATUS_ORDER = ['STARTED', 'RUNNING', 'SUSPENDED', 'COMPLETED', 'HALTED', 'FAILED'];
    const WORKFLOW_STATUSES = ['RUNNING', 'SUSPENDED', 'COMPLETED', 'HALTED', 'FAILED'];

    function chip(spec, text) {
        const meta = spec || { role: '', icon: '•', label: text };
        return h('span', { class: `chip ${meta.role}` }, h('span', { class: 'icon', 'aria-hidden': 'true' }, meta.icon), text || meta.label);
    }
    const statusChip = (status) => chip(STATUS[status] || { role: '', icon: '•', label: status }, STATUS[status]?.label || status);
    const riskChip = (risk) => chip(RISK[risk] || { role: '', icon: '•', label: risk }, RISK[risk]?.label || risk);

    // ------------------------------------------------------------------ API
    async function api(path, options = {}) {
        const method = options.method || 'GET';
        const init = { method, headers: { accept: 'application/json' }, cache: 'no-store' };
        if (options.body !== undefined) {
            init.headers['content-type'] = 'application/json';
            init.body = JSON.stringify(options.body);
        }
        if (method !== 'GET') init.headers['x-requested-with'] = 'console';
        const response = await fetch(path, init);
        const text = await response.text();
        let body;
        try {
            body = text ? JSON.parse(text) : {};
        } catch {
            body = { error: 'BAD_RESPONSE', detail: text.slice(0, 200) };
        }
        if (!response.ok) {
            const error = new Error(body.detail || body.error || `HTTP ${response.status}`);
            error.status = response.status;
            error.code = body.error;
            throw error;
        }
        return body;
    }

    // ------------------------------------------------------------------ state
    const state = {
        view: 'approvals',
        session: null,
        approvals: [],
        decisions: [],
        approvalsError: null,
        observation: null,
        observationError: null,
        workflows: [],
        byStatus: {},
        workflowsError: null,
        selectedApprovalId: null,
        selectedWorkflowId: null,
        workflowDetail: null,
        refreshMs: 15_000,
        lastRefresh: null,
        stale: false,
        tables: false,
        openTables: new Set(),
        filters: { approvals: { kind: '', risk: '', q: '' }, workflows: { status: '', workflow: '', q: '' } },
        confirm: null,
        busy: false,
        deciding: false
    };
    let timer = null;
    let ticker = null;

    // ------------------------------------------------------------------ theme
    function readTheme() {
        try {
            return localStorage.getItem('console-theme') || 'auto';
        } catch {
            return 'auto';
        }
    }
    function applyTheme(value) {
        if (value === 'auto') document.documentElement.removeAttribute('data-theme');
        else document.documentElement.setAttribute('data-theme', value);
        try {
            localStorage.setItem('console-theme', value);
        } catch {
            /* per-viewer convenience only */
        }
    }

    // ------------------------------------------------------------------ toasts & tooltip
    function toast(message, kind = 'info') {
        const element = h('div', { class: `toast ${kind}` }, message);
        $('#toasts').append(element);
        setTimeout(() => element.remove(), kind === 'error' ? 8000 : 4000);
    }
    const tooltip = $('#tooltip');
    function showTooltip(event, lines) {
        clear(tooltip);
        for (const line of lines) {
            if (line.strong) tooltip.append(h('strong', {}, line.strong));
            else {
                const row = h('div', {});
                if (line.key) row.append(h('span', { class: 'key', style: { '--k': line.key } }));
                row.append(line.text);
                tooltip.append(row);
            }
        }
        tooltip.hidden = false;
        moveTooltip(event);
    }
    function moveTooltip(event) {
        const x = event.clientX !== undefined ? event.clientX : event.target.getBoundingClientRect().left;
        const y = event.clientY !== undefined ? event.clientY : event.target.getBoundingClientRect().top;
        const rect = tooltip.getBoundingClientRect();
        tooltip.style.left = `${Math.min(window.innerWidth - rect.width - 8, x + 14)}px`;
        tooltip.style.top = `${Math.max(8, Math.min(window.innerHeight - rect.height - 8, y + 14))}px`;
    }
    function hideTooltip() {
        tooltip.hidden = true;
    }
    function hover(element, lines) {
        element.addEventListener('pointerenter', (event) => showTooltip(event, lines()));
        element.addEventListener('pointermove', moveTooltip);
        element.addEventListener('pointerleave', hideTooltip);
        element.addEventListener('focus', (event) => showTooltip(event, lines()));
        element.addEventListener('blur', hideTooltip);
    }

    // ------------------------------------------------------------------ charts
    // A figure keeps its spec; the SVG is drawn at the figure's real pixel width (and redrawn on
    // resize) so text stays 12px and marks keep their specified thickness at every size.
    const chartSpecs = new WeakMap();
    const BAR = 16;
    const GAP = 2;
    const ROW = 26;

    function drawCharts(root = document) {
        for (const figure of root.querySelectorAll('figure.chart, .timeline')) drawChart(figure);
    }
    function drawChart(figure) {
        const entry = chartSpecs.get(figure);
        if (!entry) return;
        const plot = figure.querySelector('.plot');
        if (!plot) return;
        const width = Math.max(240, Math.floor(plot.clientWidth || figure.clientWidth - 32 || 480));
        clear(plot).append(entry.type === 'bar' ? drawBars(entry.spec, width) : drawTimeline(entry.rows, entry.workflow, width));
    }

    /** Horizontal bars, one series (one colour) unless `series` names two; `status` colours bars by state. */
    function barChart(spec) {
        const rows = spec.rows || [];
        const format = spec.format || fmt.int;
        const figure = h('figure', { class: `chart${spec.wide ? ' wide' : ''}` });
        figure.append(h('figcaption', {}, h('span', { class: 'title' }, spec.title), spec.sub ? h('span', { class: 'sub' }, spec.sub) : null));
        const series = spec.series || null;
        if (series) {
            const legend = h('div', { class: 'legend' });
            series.forEach((name, index) => legend.append(h('span', { style: { '--swatch': index === 0 ? 'var(--series-1)' : 'var(--series-2)' } }, name)));
            figure.append(legend);
        }
        if (rows.length === 0 || rows.every((row) => (series ? row.values.every((v) => !v) : !row.value))) {
            figure.append(h('div', { class: 'empty-note' }, spec.empty || 'No data yet'));
            return figure;
        }
        figure.append(h('div', { class: 'plot' }));
        chartSpecs.set(figure, { type: 'bar', spec });
        const details = h('details', { open: state.tables || state.openTables.has(spec.title), ontoggle: (event) => (event.target.open ? state.openTables.add(spec.title) : state.openTables.delete(spec.title)) }, h('summary', {}, 'Table'));
        const table = h('table', {}, h('thead', {}, h('tr', {}, h('th', {}, spec.category || 'Category'), ...(series || [spec.measure || 'Value']).map((name) => h('th', { class: 'num' }, name)))));
        const tbody = h('tbody', {});
        for (const row of rows) tbody.append(h('tr', {}, h('td', {}, row.label), ...(series ? row.values : [row.value]).map((value) => h('td', { class: 'num' }, format(value)))));
        table.append(tbody);
        details.append(table);
        figure.append(details);
        return figure;
    }
    function drawBars(spec, width) {
        const rows = spec.rows;
        const format = spec.format || fmt.int;
        const series = spec.series || null;
        const labelWidth = width < 360 ? 104 : 140;
        const valueWidth = 64;
        const plotWidth = Math.max(40, width - labelWidth - valueWidth);
        const max = Math.max(...rows.map((row) => (series ? Math.max(...row.values) : row.value)), 0) || 1;
        const thickness = series ? BAR - 4 : BAR;
        const bandHeight = series ? series.length * thickness + (series.length - 1) * GAP : BAR;
        const rowHeight = bandHeight + (ROW - BAR);
        const height = rows.length * rowHeight + 4;
        const svg = s('svg', { width, height, viewBox: `0 0 ${width} ${height}`, role: 'img', 'aria-label': `${spec.title}: ${rows.map((row) => `${row.label} ${series ? row.values.map(format).join('/') : format(row.value)}`).join(', ')}` });
        svg.append(s('line', { class: 'axis', x1: labelWidth, x2: labelWidth, y1: 0, y2: height }));
        rows.forEach((row, index) => {
            const y = index * rowHeight + 2;
            svg.append(s('text', { class: 'cat', x: labelWidth - 8, y: y + bandHeight / 2, 'text-anchor': 'end', 'dominant-baseline': 'middle' }, truncate(row.label, labelWidth < 120 ? 15 : 22)));
            const values = series ? row.values : [row.value];
            values.forEach((value, seriesIndex) => {
                const barY = y + seriesIndex * (thickness + GAP);
                const barWidth = Math.max(0, (value / max) * plotWidth);
                const hit = s('rect', { class: 'hit', x: 0, y: barY - GAP, width, height: thickness + GAP * 2, tabindex: 0, 'aria-label': `${series ? series[seriesIndex] + ' ' : ''}${row.label}: ${format(value)}` });
                const colour = row.status ? row.status : seriesIndex === 1 ? 's2' : '';
                const bar = s('path', { class: `bar ${colour}`, d: roundedBar(labelWidth, barY, barWidth, thickness) });
                hover(hit, () => [{ strong: format(value) }, { key: row.status ? `var(--${row.status})` : seriesIndex === 1 ? 'var(--series-2)' : 'var(--series-1)', text: series ? `${series[seriesIndex]} · ${row.label}` : row.label }, ...(row.tip ? [{ text: row.tip }] : [])]);
                svg.append(hit, bar);
                svg.append(s('text', { class: 'val', x: labelWidth + barWidth + 6, y: barY + thickness / 2, 'dominant-baseline': 'middle' }, format(value)));
            });
        });
        return svg;
    }
    /** A bar that is square at the baseline and rounded (4px) at the data end. */
    function roundedBar(x, y, width, thickness) {
        const r = Math.min(4, width / 2, thickness / 2);
        if (width <= 0) return '';
        return `M${x},${y} h${width - r} a${r},${r} 0 0 1 ${r},${r} v${thickness - 2 * r} a${r},${r} 0 0 1 -${r},${r} h-${width - r} z`;
    }
    function truncate(text, length) {
        const value = String(text);
        return value.length > length ? `${value.slice(0, length - 1)}…` : value;
    }
    const entries = (record, order) => Object.entries(record || {}).sort(([a, va], [b, vb]) => (order ? order.indexOf(a) - order.indexOf(b) : vb - va));

    /** Step timeline (Gantt): one thin bar per step, coloured by outcome with the outcome in the label. */
    function timelineChart(rows, workflow) {
        const wrap = h('div', { class: 'timeline' });
        if (!rows.length) {
            wrap.append(h('p', { class: 'empty-note' }, 'No steps have run yet.'));
            return wrap;
        }
        wrap.append(h('div', { class: 'plot' }));
        chartSpecs.set(wrap, { type: 'timeline', rows, workflow });
        return wrap;
    }
    function drawTimeline(rows, workflow, width) {
        const now = Date.now();
        const t0 = Math.min(new Date(workflow.createdAt).getTime(), ...rows.map((row) => new Date(row.startedAt).getTime()));
        const openEnd = workflow.status === 'RUNNING' || workflow.status === 'SUSPENDED' ? now : new Date(workflow.updatedAt).getTime();
        const t1 = Math.max(t0 + 1000, ...rows.map((row) => (row.endedAt ? new Date(row.endedAt).getTime() : openEnd)));
        const span = t1 - t0;
        const labelWidth = width < 480 ? 120 : 170;
        const noteWidth = width < 480 ? 130 : 200;
        const plotWidth = Math.max(60, width - labelWidth - noteWidth);
        const rowHeight = 24;
        const height = rows.length * rowHeight + 22;
        const x = (ms) => labelWidth + ((ms - t0) / span) * plotWidth;
        const svg = s('svg', { width, height, viewBox: `0 0 ${width} ${height}`, role: 'img', 'aria-label': `Timeline: ${rows.map((row) => `${row.step} ${row.outcome}`).join(', ')}` });
        for (const fraction of [0, 0.5, 1]) {
            const tx = labelWidth + fraction * plotWidth;
            svg.append(s('line', { class: 'tick', x1: tx, x2: tx, y1: 0, y2: rows.length * rowHeight }));
            svg.append(s('text', { class: 'tick-label', x: tx, y: rows.length * rowHeight + 14, 'text-anchor': fraction === 0 ? 'start' : fraction === 1 ? 'end' : 'middle' }, `+${fmt.duration(fraction * span)}`));
        }
        rows.forEach((row, index) => {
            const y = index * rowHeight;
            const start = new Date(row.startedAt).getTime();
            const end = row.endedAt ? new Date(row.endedAt).getTime() : openEnd;
            const x1 = x(start);
            const barWidth = Math.max(3, x(end) - x1);
            svg.append(s('text', { class: 'row-label', x: labelWidth - 8, y: y + rowHeight / 2, 'text-anchor': 'end', 'dominant-baseline': 'middle' }, truncate(row.step, labelWidth < 150 ? 16 : 24)));
            const hit = s('rect', { class: 'hit', x: 0, y, width, height: rowHeight, tabindex: 0, 'aria-label': `${row.step}: ${row.outcome}, ${fmt.duration(row.durationMs ?? end - start)}` });
            const bar = s('rect', { class: `tl ${row.outcome}`, x: x1, y: y + (rowHeight - 12) / 2, width: barWidth, height: 12 });
            hover(hit, () => [
                { strong: `${row.step} · ${row.outcome}` },
                { text: `${fmt.time(row.startedAt)} → ${row.endedAt ? fmt.clock(row.endedAt) : 'in flight'}` },
                { text: `${fmt.duration(row.durationMs ?? end - start)}${row.retries ? ` · ${row.retries} retr${row.retries === 1 ? 'y' : 'ies'}` : ''}${row.waitedMs ? ` · waited ${fmt.duration(row.waitedMs)}` : ''}` },
                ...(row.detail ? [{ text: row.detail }] : [])
            ]);
            const meta = STATUS[row.outcome.toUpperCase()] || { icon: '•' };
            const note = `${meta.icon} ${row.outcome}${row.retries ? ` ×${row.retries + 1}` : ''} · ${row.waitedMs ? `waited ${fmt.duration(row.waitedMs)}` : fmt.duration(row.durationMs ?? end - start)}`;
            svg.append(hit, bar, s('text', { class: 'val', x: Math.min(x1 + barWidth + 6, width - noteWidth + 4), y: y + rowHeight / 2, 'dominant-baseline': 'middle' }, truncate(note, noteWidth < 150 ? 18 : 32)));
        });
        return svg;
    }

    // ------------------------------------------------------------------ session & shell
    function renderSession() {
        const session = state.session;
        const chipElement = $('#session-chip');
        chipElement.className = 'session';
        if (!session) {
            chipElement.textContent = '…';
            return;
        }
        if (session.user) {
            chipElement.classList.add(session.user.verified ? 'verified' : 'unverified');
            chipElement.textContent = `${session.user.email || session.user.id} · ${session.mode}${session.user.verified ? '' : ' · unverified'}`;
        } else {
            chipElement.classList.add('unverified');
            chipElement.textContent = `not signed in · ${session.mode}`;
        }
        const notice = $('#notice');
        const message = !session.user ? 'No identity was forwarded by the ingress: you can look, but decisions need a signed-in user (CONSOLE_USER_HEADER).' : session.notice;
        notice.hidden = !message;
        notice.classList.toggle('critical', Boolean(message) && session.mode === 'live');
        notice.textContent = message ? `${message} Console ${session.version}.` : '';
    }

    function renderRefreshStatus() {
        const element = $('#refresh-status');
        element.classList.toggle('stale', state.stale);
        if (!state.lastRefresh) element.textContent = state.stale ? 'Unreachable' : 'Connecting…';
        else element.textContent = `${state.stale ? 'Stale · last ' : 'Updated '}${fmt.ago(state.lastRefresh)}`;
        $('#refresh-now').disabled = state.busy;
    }

    function renderBadge() {
        const badge = $('#pending-badge');
        const count = state.approvals.length;
        badge.hidden = count === 0;
        badge.textContent = String(count);
        document.title = count ? `(${count}) RedBank Console` : 'RedBank Console';
    }

    // ------------------------------------------------------------------ approvals view
    function filteredApprovals() {
        const { kind, risk, q } = state.filters.approvals;
        const needle = q.trim().toLowerCase();
        return state.approvals.filter((entry) => (!kind || entry.kind === kind) && (!risk || entry.riskLevel === risk) && (!needle || [entry.subject, entry.workflow, entry.workflowId, entry.requestId, entry.requestedBy].some((field) => String(field || '').toLowerCase().includes(needle))));
    }

    function renderQueue() {
        const list = clear($('#queue-list'));
        const items = filteredApprovals();
        $('#queue-count').textContent = state.approvalsError ? 'Orchestrator unreachable' : `${items.length} pending${items.length !== state.approvals.length ? ` (of ${state.approvals.length})` : ''}`;
        if (state.approvalsError) {
            list.append(h('li', { class: 'empty' }, state.approvalsError));
            return;
        }
        if (!items.length) {
            list.append(h('li', { class: 'empty' }, state.approvals.length ? 'Nothing matches these filters.' : 'Nothing is waiting for a decision.'));
            return;
        }
        if (!items.some((entry) => entry.requestId === state.selectedApprovalId)) state.selectedApprovalId = items[0].requestId;
        for (const entry of items) {
            const item = h(
                'li',
                { class: `queue-item${entry.requestId === state.selectedApprovalId ? ' selected' : ''}` },
                h(
                    'button',
                    { type: 'button', onclick: () => selectApproval(entry.requestId) },
                    h('div', { class: 'queue-kind' }, h('span', {}, KIND[entry.kind] || entry.kind), h('span', {}, fmt.ago(entry.requestedAt))),
                    h('div', { class: 'queue-subject' }, entry.subject),
                    h('div', { class: 'queue-meta' }, riskChip(entry.riskLevel), h('span', {}, entry.workflow), entry.requestedBy ? h('span', {}, `by ${entry.requestedBy}`) : null)
                )
            );
            list.append(item);
        }
    }
    function selectApproval(requestId) {
        state.selectedApprovalId = requestId;
        state.confirm = null;
        history.replaceState(null, '', `#/approvals/${encodeURIComponent(requestId)}`);
        renderQueue();
        renderApprovalDetail();
    }

    let renderedApproval = null;
    function renderApprovalDetail() {
        const panel = $('#approval-detail');
        const entry = state.approvals.find((candidate) => candidate.requestId === state.selectedApprovalId);
        // A refresh that changes nothing leaves the panel alone, so a comment being typed survives it.
        const signature = entry ? JSON.stringify([entry, state.session?.user]) : null;
        if (signature && signature === renderedApproval) return;
        renderedApproval = signature;
        clear(panel);
        if (!entry) {
            panel.append(h('p', { class: 'empty' }, state.approvals.length ? 'Select an approval to review it.' : 'The queue is empty — nothing needs a person right now.'));
            return;
        }
        panel.append(
            h('div', { class: 'detail-head' }, h('h2', {}, entry.subject), riskChip(entry.riskLevel), chip({ role: 'info', icon: '◆', label: KIND[entry.kind] || entry.kind })),
            h(
                'dl',
                { class: 'kv' },
                h('dt', {}, 'Workflow'),
                h('dd', {}, h('a', { href: `#/workflows/${encodeURIComponent(entry.workflowId)}` }, `${entry.workflow} · ${entry.workflowId}`)),
                h('dt', {}, 'Requested'),
                h('dd', {}, `${fmt.time(entry.requestedAt)} (${fmt.ago(entry.requestedAt)})${entry.requestedBy ? ` by ${entry.requestedBy}` : ''} · via ${entry.agentId}`),
                h('dt', {}, 'Request id'),
                h('dd', {}, h('code', {}, entry.requestId))
            ),
            h('div', { class: 'context' }, entry.context || '(no context given)')
        );
        const detail = entry.detail || {};
        const assignments = [];
        if (detail.kind === 'cab-gate') renderCabGate(panel, detail);
        else if (detail.kind === 'grounding-review') renderGroundingReview(panel, detail);
        else if (detail.kind === 'domain-assignment') renderDomainAssignment(panel, detail, assignments);
        else renderGenericApproval(panel, detail);
        panel.append(decisionForm(entry, assignments));
        drawCharts(panel);
    }

    function kvList(pairs) {
        const list = h('dl', { class: 'kv' });
        for (const [key, value] of pairs) {
            if (value === undefined || value === null || value === '') continue;
            list.append(h('dt', {}, key), h('dd', {}, value instanceof Node ? value : String(value)));
        }
        return list;
    }
    function statTiles(pairs) {
        return h('div', { class: 'stats' }, ...pairs.map(([label, value]) => h('div', { class: 'stat' }, h('div', { class: 'label' }, label), h('div', { class: 'value' }, String(value)))));
    }
    function simpleTable(columns, rows) {
        const table = h('table', {}, h('thead', {}, h('tr', {}, ...columns.map((column) => h('th', { class: column.num ? 'num' : '' }, column.label)))));
        const body = h('tbody', {});
        for (const row of rows) body.append(h('tr', {}, ...columns.map((column) => h('td', { class: column.num ? 'num' : '' }, column.render ? column.render(row) : row[column.key] ?? '—'))));
        table.append(body);
        return h('div', { class: 'table-wrap' }, table);
    }

    function renderCabGate(panel, detail) {
        const design = detail.design;
        if (design) {
            panel.append(h('h3', {}, 'Design'));
            panel.append(
                kvList([
                    ['Service', design.serviceName],
                    ['Domain', `${design.domain}${design.boundedContext ? ` · ${design.boundedContext}` : ''}`],
                    ['Risk', riskChip(design.riskLevel)],
                    ['PCI scope', design.pciScope],
                    ['External exposure', design.externalExposure === undefined ? undefined : design.externalExposure ? 'yes — internet-facing' : 'no'],
                    ['Grounding', design.grounded === undefined ? undefined : design.grounded ? '✓ grounded in the ubiquitous language' : '✕ not grounded'],
                    ['Fingerprint', design.fingerprint ? h('code', {}, design.fingerprint) : undefined]
                ]),
                statTiles([
                    ['Aggregates', design.aggregates],
                    ['Commands', design.commands],
                    ['Events', design.events],
                    ['Policy adjustments', design.adjustments.length]
                ])
            );
            if (design.matchedTerms?.length) panel.append(h('p', { class: 'note' }, 'Vocabulary matched: '), h('div', { class: 'chips' }, ...design.matchedTerms.slice(0, 40).map((term) => h('span', { class: 'term' }, term))));
            if (design.adjustments.length) panel.append(simpleTable([{ label: 'Rule', key: 'rule' }, { label: 'Severity', key: 'severity' }, { label: 'Adjustment', key: 'detail' }], design.adjustments));
        }
        const scan = detail.scan;
        if (scan) {
            panel.append(h('h3', {}, 'Regulatory scan'));
            panel.append(
                kvList([
                    ['LLD', scan.lldId],
                    ['Verdict', scan.isValid === undefined ? 'no verdict recorded' : scan.isValid ? chip(STATUS.COMPLETED, 'Compliant') : chip(RISK.CRITICAL, 'Violations found')],
                    ['Severity', scan.severity],
                    ['Rationale', scan.summary]
                ])
            );
            if (scan.codes.length) panel.append(h('div', { class: 'chips' }, ...scan.codes.map((code) => h('span', { class: 'term' }, code))));
            if (scan.references.length) panel.append(h('p', { class: 'note' }, `Cited: ${scan.references.join(' · ')}`));
        }
        const matrix = detail.buildVsBuy;
        if (matrix) {
            panel.append(h('h3', {}, 'Build vs buy'));
            panel.append(
                kvList([
                    ['Recommendation', matrix.decision],
                    ['Margin', matrix.margin === undefined ? undefined : fmt.num(matrix.margin)],
                    ['Estimated build cost', matrix.estimatedBuildCostUsd === undefined ? undefined : fmt.usd(matrix.estimatedBuildCostUsd)],
                    ['Risk', matrix.riskLevel ? riskChip(matrix.riskLevel) : undefined]
                ])
            );
            if (matrix.buildScore !== undefined || matrix.buyScore !== undefined) {
                panel.append(
                    barChart({
                        title: 'Decision matrix score',
                        sub: 'higher favours that option',
                        rows: [
                            { label: 'Build', value: matrix.buildScore || 0 },
                            { label: 'Buy (SaaS)', value: matrix.buyScore || 0 }
                        ],
                        format: fmt.num,
                        category: 'Option',
                        measure: 'Score'
                    })
                );
            }
        }
        if (detail.techDebt && Object.keys(detail.techDebt).length) {
            panel.append(h('h3', {}, 'Technical debt of the current component'));
            panel.append(kvList(Object.entries(detail.techDebt).map(([key, value]) => [key, typeof value === 'object' ? JSON.stringify(value) : value])));
        }
        panel.append(h('p', { class: 'note' }, 'Approving lets the workflow build the service; denying halts it with your comment as the reason.'));
    }

    function renderGroundingReview(panel, detail) {
        panel.append(h('h3', {}, 'Ungrounded vocabulary'));
        panel.append(kvList([['Service', detail.serviceName], ['Domain', `${detail.domain}${detail.boundedContext ? ` · ${detail.boundedContext}` : ''}`], ['Terms', `${detail.terms.length}`]]));
        panel.append(
            simpleTable(
                [
                    { label: 'Term', render: (row) => h('span', { class: 'term' }, row.term) },
                    { label: 'Where', key: 'path' },
                    { label: 'Why', key: 'message' },
                    { label: 'Closest known term', render: (row) => (row.suggestion ? h('span', { class: 'term' }, row.suggestion) : '—') }
                ],
                detail.terms
            )
        );
        panel.append(h('p', { class: 'note' }, `Approving accepts these ${detail.terms.length} term(s) into the ${detail.domain} ubiquitous language and continues the design. Denying rejects the design; name the terms to replace in your comment.`));
    }

    function renderDomainAssignment(panel, detail, assignments) {
        panel.append(h('h3', {}, 'Bounded contexts without an owning domain'));
        panel.append(kvList([['Estate', detail.estate], ['Unmapped', `${detail.unmapped.length}`], ['Already mapped', detail.mapped.length ? detail.mapped.map((entry) => `${entry.name} → ${entry.domain}`).join(' · ') : 'none']]));
        const table = h('table', { class: 'assign' }, h('thead', {}, h('tr', {}, h('th', {}, 'Bounded context'), h('th', {}, 'Owning domain'))));
        const body = h('tbody', {});
        for (const context of detail.unmapped) {
            const select = h('select', { 'aria-label': `Domain for ${context}` }, h('option', { value: '' }, '— leave unassigned (skipped) —'), ...detail.domains.map((domain) => h('option', { value: domain }, domain)));
            assignments.push({ context, select });
            body.append(h('tr', {}, h('td', {}, context), h('td', {}, select)));
        }
        table.append(body);
        panel.append(h('div', { class: 'table-wrap' }, table));
        panel.append(h('p', { class: 'note' }, 'Approving develops a microservice per assigned context; contexts left unassigned are skipped, not blocked. Denying halts the estate workflow.'));
    }

    function renderGenericApproval(panel, detail) {
        panel.append(h('h3', {}, 'Details'));
        panel.append(kvList(Object.entries(detail.metadata || {}).map(([key, value]) => [key, typeof value === 'object' ? JSON.stringify(value) : String(value)])));
    }

    function decisionForm(entry, assignments) {
        const form = h('div', { class: 'decision' });
        const canDecide = Boolean(state.session?.user);
        const comment = h('textarea', { placeholder: entry.kind === 'grounding-review' ? 'Optional. Which terms to replace and with what — it becomes the halt reason on a denial.' : 'Comment (optional; recorded with the decision)', 'aria-label': 'Decision comment', disabled: !canDecide });
        if (entry.kind === 'grounding-review' && entry.detail.terms.some((term) => term.suggestion)) {
            form.append(
                h('p', { class: 'note' }, h('button', { type: 'button', class: 'btn small', onclick: () => (comment.value = entry.detail.terms.filter((term) => term.suggestion).map((term) => `${term.term} → ${term.suggestion}`).join('\n')) }, 'Prefill the comment with the suggested replacements'))
            );
        }
        form.append(comment);
        const actions = h('div', { class: 'actions' });
        const approve = h('button', { type: 'button', class: 'btn approve', disabled: !canDecide }, h('span', { class: 'icon', 'aria-hidden': 'true' }, '✓'), 'Approve');
        const deny = h('button', { type: 'button', class: 'btn deny', disabled: !canDecide }, h('span', { class: 'icon', 'aria-hidden': 'true' }, '✕'), 'Deny');
        const hint = h('span', { class: 'note' }, canDecide ? (state.session.user.verified ? `Recorded as console:${state.session.user.id} (verified).` : `Recorded as console:${state.session.user.id}, unverified.`) : 'Sign in through the ingress to decide.');
        const arm = (button, approved) => {
            button.addEventListener('click', async () => {
                if (state.confirm !== `${entry.requestId}:${approved}`) {
                    state.confirm = `${entry.requestId}:${approved}`;
                    approve.classList.toggle('confirming', approved);
                    deny.classList.toggle('confirming', !approved);
                    const unassigned = approved ? assignments.filter((row) => !row.select.value).length : 0;
                    button.lastChild.textContent = approved ? (unassigned && unassigned === assignments.length ? `Confirm — skip all ${unassigned} context(s)` : unassigned ? `Confirm — ${unassigned} left unassigned` : 'Confirm approval') : 'Confirm denial';
                    setTimeout(() => {
                        if (state.confirm === `${entry.requestId}:${approved}`) {
                            state.confirm = null;
                            button.classList.remove('confirming');
                            button.lastChild.textContent = approved ? 'Approve' : 'Deny';
                        }
                    }, 6000);
                    return;
                }
                await submitDecision(entry, approved, comment.value, assignments);
            });
        };
        arm(approve, true);
        arm(deny, false);
        actions.append(approve, deny, hint);
        form.append(actions);
        return form;
    }

    async function submitDecision(entry, approved, comment, assignments) {
        const picked = assignments.filter((row) => row.select.value).map((row) => ({ context: row.context, domain: row.select.value }));
        state.confirm = null;
        state.deciding = true;
        for (const button of document.querySelectorAll('.decision .btn')) button.disabled = true;
        try {
            const result = await api(`/api/approvals/${encodeURIComponent(entry.requestId)}/decision`, { method: 'POST', body: { approved, comment: comment.trim() || undefined, assignments: picked.length ? picked : undefined } });
            toast(`${approved ? 'Approved' : 'Denied'} ${entry.subject} — workflow ${result.workflowId} is ${result.status}.`);
            state.approvals = state.approvals.filter((candidate) => candidate.requestId !== entry.requestId);
            state.selectedApprovalId = null;
            renderBadge();
            renderQueue();
            renderApprovalDetail();
            await refresh();
        } catch (error) {
            toast(error.status === 404 ? 'That approval was already decided (or the workflow moved on).' : error.status === 409 ? 'Already decided.' : `Decision failed: ${error.message}`, 'error');
            await refresh();
        } finally {
            state.deciding = false;
        }
    }

    function renderDecisions() {
        const wrap = clear($('#decisions-table'));
        if (!state.decisions.length) {
            wrap.append(h('p', { class: 'empty' }, 'No decisions recorded yet.'));
            return;
        }
        wrap.append(
            simpleTable(
                [
                    { label: 'When', render: (row) => fmt.time(row.decidedAt) },
                    { label: 'Subject', key: 'subject' },
                    { label: 'Decision', render: (row) => (row.approved ? chip(STATUS.COMPLETED, 'Approved') : chip(RISK.CRITICAL, 'Denied')) },
                    { label: 'By', key: 'approver' },
                    { label: 'Evidence', render: (row) => `${row.evidence.type}${row.evidence.verified ? ' ✓' : ' (unverified)'}` },
                    { label: 'Workflow', render: (row) => h('a', { href: `#/workflows/${encodeURIComponent(row.workflowId)}` }, `${row.workflow} · ${row.step}`) },
                    { label: 'Comment', render: (row) => truncate(row.comment || '—', 120) }
                ],
                state.decisions.slice(0, 50)
            )
        );
    }

    // ------------------------------------------------------------------ observation view
    function tile(label, value, sub, subRole, hero) {
        return h('div', { class: `tile${hero ? ' hero' : ''}` }, h('div', { class: 'label' }, label), h('div', { class: 'value' }, value), sub ? h('div', { class: `sub ${subRole || ''}` }, sub) : null);
    }

    function renderObservation() {
        const tiles = clear($('#kpi-tiles'));
        const charts = clear($('#charts'));
        const services = clear($('#services-table'));
        const observation = state.observation;
        $('#observation-taken').textContent = observation ? `Scraped ${fmt.time(observation.takenAt)}` : state.observationError ? `Scrape failed: ${state.observationError}` : '';
        if (!observation) {
            tiles.append(h('p', { class: 'empty' }, state.observationError || 'Waiting for the first scrape…'));
            return;
        }
        const up = observation.services.filter((service) => service.up).length;
        const inference = observation.inference;
        const cloud = inference.tiers.find((tier) => tier.tier === 'cloud');
        const cloudShare = inference.totalCalls ? (cloud?.calls || 0) / inference.totalCalls : 0;
        const groundingTotal = Object.values(observation.grounding.outcomes).reduce((sum, value) => sum + value, 0);
        const rejected = observation.grounding.outcomes.rejected || 0;
        const running = state.byStatus.RUNNING || 0;
        const suspended = state.byStatus.SUSPENDED || 0;
        tiles.append(
            tile('Services up', `${up} / ${observation.services.length}`, up === observation.services.length ? '✓ all answering' : `✕ ${observation.services.length - up} down`, up === observation.services.length ? 'good' : 'critical'),
            tile('Pending approvals', fmt.int(state.approvals.length), state.approvals.length ? `oldest ${fmt.ago(state.approvals[0].requestedAt)}` : 'queue empty'),
            tile('Workflows in flight', fmt.int(running + suspended), `${running} running · ${suspended} suspended`),
            tile('Inference calls', fmt.compact(inference.totalCalls), `${fmt.pct(cloudShare)} on the cloud tier`, cloudShare > 0.25 ? 'critical' : ''),
            tile('Inference cost', fmt.usd(inference.totalCostUsd), inference.cacheSavedUsd ? `${fmt.usd(inference.cacheSavedUsd)} saved by the cache` : 'nothing saved by the cache yet'),
            tile('Cache hits', fmt.compact(inference.cacheHits), inference.totalCalls ? `${fmt.pct(inference.cacheHits / (inference.cacheHits + inference.totalCalls))} of prompts` : ''),
            tile('Grounding rejections', fmt.int(rejected), groundingTotal ? `${fmt.pct(rejected / groundingTotal)} of ${fmt.int(groundingTotal)} checks` : 'no checks yet', rejected ? 'critical' : 'good'),
            tile('Dead letters', fmt.int(Object.values(observation.events.deadLettered).reduce((sum, value) => sum + value, 0)), Object.keys(observation.events.deadLettered).length ? Object.keys(observation.events.deadLettered).join(', ') : 'none', Object.keys(observation.events.deadLettered).length ? 'critical' : 'good')
        );

        charts.append(
            barChart({ title: 'Inference calls by tier', sub: 'lifetime, every agent', rows: inference.tiers.map((tier) => ({ label: tier.tier, value: tier.calls })), category: 'Tier', measure: 'Calls' }),
            barChart({ title: 'Inference cost by tier', sub: 'USD, lifetime', rows: inference.tiers.map((tier) => ({ label: tier.tier, value: tier.costUsd })), format: fmt.usd, category: 'Tier', measure: 'USD' }),
            barChart({
                title: 'Inference latency by tier',
                sub: 'seconds, from the duration histogram',
                rows: inference.tiers.filter((tier) => tier.p50Seconds !== undefined).map((tier) => ({ label: tier.tier, values: [tier.p50Seconds || 0, tier.p95Seconds || 0] })),
                series: ['p50', 'p95'],
                format: (value) => fmt.seconds(value),
                category: 'Tier',
                empty: 'No latency histogram yet'
            }),
            barChart({
                title: 'Workflow transitions by status',
                sub: 'lifetime transitions',
                rows: entries(observation.workflows.transitions, STATUS_ORDER).map(([status, value]) => ({ label: `${STATUS[status]?.icon || '•'} ${STATUS[status]?.label || status}`, value, status: STATUS[status]?.role === 'info' ? '' : STATUS[status]?.role })),
                category: 'Status',
                measure: 'Transitions'
            }),
            barChart({ title: 'Grounding outcomes', sub: 'design checks against the ubiquitous language', rows: entries(observation.grounding.outcomes).map(([outcome, value]) => ({ label: outcome, value })), category: 'Outcome', measure: 'Checks' }),
            barChart({ title: 'Grounding issues by check', sub: 'what the sandwich caught', rows: entries(observation.grounding.issuesByCheck).map(([check, value]) => ({ label: check, value })), category: 'Check', measure: 'Issues' }),
            barChart({ title: 'Vocabulary canonical lookups', sub: `avg ${observation.vocabulary.promptMatches.count ? fmt.num(observation.vocabulary.promptMatches.sum / observation.vocabulary.promptMatches.count) : '—'} matched terms per prompt`, rows: entries(observation.vocabulary.canonicalLookups).map(([outcome, value]) => ({ label: outcome, value })), category: 'Outcome', measure: 'Lookups' }),
            barChart({ title: 'HTTP requests by service', sub: 'lifetime', rows: entries(observation.http.requestsByService).map(([service, value]) => ({ label: service, value, tip: observation.http.errorsByService[service] ? `${fmt.int(observation.http.errorsByService[service])} × 5xx` : 'no 5xx' })), category: 'Service', measure: 'Requests' }),
            barChart({ title: 'HTTP 5xx by service', sub: 'lifetime', rows: entries(observation.http.errorsByService).map(([service, value]) => ({ label: service, value })), category: 'Service', measure: '5xx', empty: 'No server errors' })
        );

        const gatewayRow = h('figure', { class: 'chart wide' }, h('figcaption', {}, h('span', { class: 'title' }, 'Gateway'), h('span', { class: 'sub' }, 'intents, approvals, rate limiting, webhooks')));
        gatewayRow.append(
            h(
                'div',
                { class: 'chart-row' },
                barChart({ title: 'Intents', rows: entries(observation.gateway.intents).map(([outcome, value]) => ({ label: outcome, value })), category: 'Outcome' }),
                barChart({ title: 'Approvals', rows: entries(observation.gateway.approvals).map(([outcome, value]) => ({ label: outcome, value })), category: 'Outcome' }),
                barChart({ title: 'Rate limited', rows: entries(observation.gateway.rateLimited).map(([scope, value]) => ({ label: scope, value })), category: 'Scope', empty: 'Nothing throttled' }),
                barChart({ title: 'Jira webhooks', rows: entries(observation.gateway.webhooks).map(([outcome, value]) => ({ label: outcome, value })), category: 'Outcome' })
            )
        );
        charts.append(gatewayRow);

        const safety = h('figure', { class: 'chart wide' }, h('figcaption', {}, h('span', { class: 'title' }, 'Safety and delivery'), h('span', { class: 'sub' }, 'escalations, circuit breaker, kill switch, git')));
        safety.append(
            h(
                'div',
                { class: 'chart-row' },
                barChart({ title: 'Cloud requests', rows: entries(inference.cloudRequests).map(([outcome, value]) => ({ label: outcome, value })), category: 'Outcome', empty: 'No cloud calls' }),
                barChart({ title: 'Circuit breaker events', rows: entries(inference.circuitEvents).map(([event, value]) => ({ label: event, value })), category: 'Event', empty: 'Circuit quiet' }),
                barChart({ title: 'Kill switch', rows: entries(observation.killSwitch.executions).map(([neutralised, value]) => ({ label: neutralised === 'true' ? 'neutralised' : 'clean', value })), category: 'Outcome', empty: 'No executions' }),
                barChart({ title: 'Pull requests', rows: entries(observation.git).map(([outcome, value]) => ({ label: outcome, value })), category: 'Outcome', empty: 'No PRs yet' })
            )
        );
        if (inference.escalations.length) {
            safety.append(h('h3', {}, 'Escalations'));
            safety.append(simpleTable([{ label: 'From', key: 'from' }, { label: 'To', key: 'to' }, { label: 'Reason', key: 'reason' }, { label: 'Count', key: 'count', num: true, render: (row) => fmt.int(row.count) }], inference.escalations));
        }
        safety.append(
            h(
                'p',
                { class: 'note' },
                `${fmt.int(observation.workflows.stepRetries)} step retries · activities ${Object.entries(observation.workflows.activities)
                    .map(([outcome, value]) => `${fmt.int(value)} ${outcome}`)
                    .join(', ') || 'none yet'}${observation.workflows.activityP95Seconds !== undefined ? ` · activity p95 ${fmt.seconds(observation.workflows.activityP95Seconds)}` : ''}`
            )
        );
        charts.append(safety);

        services.append(
            simpleTable(
                [
                    { label: 'Service', key: 'name' },
                    { label: 'State', render: (row) => (row.up ? chip(STATUS.COMPLETED, 'Up') : chip(RISK.CRITICAL, 'Down')) },
                    { label: 'Latency', num: true, render: (row) => `${fmt.int(row.latencyMs)} ms` },
                    { label: 'Mode', render: (row) => String(row.health.mode || '—') },
                    { label: 'Version', render: (row) => String(row.health.version || '—') },
                    { label: 'LLM', render: (row) => String(row.health.llm || '—') },
                    { label: 'Escalation', render: (row) => String(row.health.escalation || '—') },
                    { label: 'Vocabulary', render: (row) => String(row.health.vocabularyIndex || '—') },
                    { label: 'Requests', num: true, render: (row) => fmt.int(observation.http.requestsByService[row.name] || 0) },
                    { label: '5xx', num: true, render: (row) => fmt.int(observation.http.errorsByService[row.name] || 0) },
                    { label: 'Note', render: (row) => row.error || (row.health.missingActivities?.length ? `missing activities: ${row.health.missingActivities.join(', ')}` : '—') }
                ],
                observation.services
            )
        );
        drawCharts($('#view-observation'));
    }

    // ------------------------------------------------------------------ workflows view
    function filteredWorkflows() {
        const { status, workflow, q } = state.filters.workflows;
        const needle = q.trim().toLowerCase();
        return state.workflows.filter((entry) => (!status || entry.status === status) && (!workflow || entry.workflow === workflow) && (!needle || entry.workflowId.toLowerCase().includes(needle)));
    }
    function renderWorkflows() {
        const tiles = clear($('#workflow-tiles'));
        for (const status of WORKFLOW_STATUSES) {
            const count = state.byStatus[status] || 0;
            const tileElement = tile(STATUS[status].label, fmt.int(count), `${STATUS[status].icon} ${status.toLowerCase()}`, count && (status === 'FAILED' || status === 'HALTED') ? 'critical' : '');
            tileElement.classList.add('clickable');
            tileElement.style.cursor = 'pointer';
            tileElement.addEventListener('click', () => {
                state.filters.workflows.status = state.filters.workflows.status === status ? '' : status;
                $('#workflow-filters select[name="status"]').value = state.filters.workflows.status;
                renderWorkflows();
            });
            tiles.append(tileElement);
        }
        const names = Array.from(new Set(state.workflows.map((entry) => entry.workflow))).sort();
        const select = $('#workflow-filters select[name="workflow"]');
        const current = select.value;
        clear(select).append(h('option', { value: '' }, 'All workflows'), ...names.map((name) => h('option', { value: name }, name)));
        select.value = names.includes(current) ? current : '';

        const wrap = clear($('#workflows-table'));
        if (state.workflowsError) {
            wrap.append(h('p', { class: 'empty' }, state.workflowsError));
            return;
        }
        const rows = filteredWorkflows();
        if (!rows.length) {
            wrap.append(h('p', { class: 'empty' }, state.workflows.length ? 'Nothing matches these filters.' : 'No workflows yet.'));
            return;
        }
        const table = h('table', {}, h('thead', {}, h('tr', {}, h('th', {}, 'Workflow'), h('th', {}, 'Status'), h('th', { class: 'num' }, 'Step'), h('th', {}, 'Waiting for'))));
        const body = h('tbody', {});
        for (const entry of rows) {
            const row = h(
                'tr',
                { class: `clickable${entry.workflowId === state.selectedWorkflowId ? ' selected' : ''}`, tabindex: 0, onclick: () => selectWorkflow(entry.workflowId), onkeydown: (event) => event.key === 'Enter' && selectWorkflow(entry.workflowId) },
                h('td', {}, h('div', {}, entry.workflow), h('div', { class: 'id' }, entry.workflowId), h('div', { class: 'note', title: fmt.time(entry.updatedAt) }, `${entry.parent ? `child of ${entry.parent.workflowId} · ` : ''}updated ${fmt.ago(entry.updatedAt)}`)),
                h('td', {}, statusChip(entry.status)),
                h('td', { class: 'num' }, entry.steps ? `${Math.min(entry.currentStep + 1, entry.steps)} / ${entry.steps}` : String(entry.currentStep + 1)),
                h('td', {}, awaitingText(entry))
            );
            body.append(row);
        }
        table.append(body);
        wrap.append(table);
    }
    function awaitingText(entry) {
        if (entry.awaiting?.type === 'approval') return h('a', { href: `#/approvals/${encodeURIComponent(entry.awaiting.requestId || '')}`, title: entry.awaiting.requestId || '' }, `approval ${truncate(entry.awaiting.requestId || '', 9)}`);
        if (entry.awaiting?.type === 'children') return `${(entry.awaiting.workflowIds || []).length} child workflow(s)`;
        if (entry.status === 'HALTED') return h('span', { title: entry.haltReason || '' }, truncate(entry.haltReason || 'halted', 56));
        if (entry.status === 'FAILED') return h('span', { title: entry.error || '' }, truncate(entry.error || 'failed', 56));
        return '—';
    }
    async function selectWorkflow(workflowId) {
        state.selectedWorkflowId = workflowId;
        history.replaceState(null, '', `#/workflows/${encodeURIComponent(workflowId)}`);
        renderWorkflows();
        await loadWorkflowDetail();
    }
    async function loadWorkflowDetail() {
        if (!state.selectedWorkflowId) {
            state.workflowDetail = null;
            renderWorkflowDetail();
            return;
        }
        try {
            state.workflowDetail = await api(`/api/workflows/${encodeURIComponent(state.selectedWorkflowId)}`);
        } catch (error) {
            state.workflowDetail = { error: error.status === 404 ? 'This workflow no longer exists.' : error.message };
        }
        renderWorkflowDetail();
    }
    let renderedWorkflow = null;
    function renderWorkflowDetail() {
        const panel = $('#workflow-detail');
        const detail = state.workflowDetail;
        const signature = detail ? JSON.stringify([detail.state?.workflowId, detail.state?.updatedAt, detail.state?.status, detail.error, state.session?.user]) : null;
        if (signature && signature === renderedWorkflow) return;
        renderedWorkflow = signature;
        clear(panel);
        if (!detail) {
            panel.append(h('p', { class: 'empty' }, 'Select a workflow to see its timeline.'));
            return;
        }
        if (detail.error) {
            panel.append(h('p', { class: 'empty' }, detail.error));
            return;
        }
        const workflow = detail.state;
        panel.append(
            h('div', { class: 'detail-head' }, h('h2', {}, workflow.workflow), statusChip(workflow.status)),
            kvList([
                ['Id', h('code', {}, workflow.workflowId)],
                ['Parent', workflow.parent ? h('a', { href: `#/workflows/${encodeURIComponent(workflow.parent.workflowId)}` }, `${workflow.parent.workflowId}${workflow.parent.step ? ` · ${workflow.parent.step}` : ''}`) : undefined],
                ['Created', `${fmt.time(workflow.createdAt)} (${fmt.ago(workflow.createdAt)})`],
                ['Updated', `${fmt.time(workflow.updatedAt)} (${fmt.ago(workflow.updatedAt)})`],
                ['Step', String(workflow.currentStep + 1)],
                ['Waiting for', workflow.awaiting ? (workflow.awaiting.type === 'approval' ? h('a', { href: `#/approvals/${encodeURIComponent(workflow.awaiting.requestId || '')}` }, `approval ${workflow.awaiting.requestId || ''}`) : `${(workflow.awaiting.workflowIds || []).length} child workflow(s)`) : undefined],
                ['Halt reason', workflow.haltReason],
                ['Error', workflow.error]
            ])
        );
        if (workflow.awaiting?.context) panel.append(h('div', { class: 'context' }, workflow.awaiting.context));
        panel.append(h('h3', {}, 'Timeline'));
        panel.append(timelineChart(detail.timeline || [], workflow));
        if (workflow.status === 'RUNNING') {
            const recover = h('button', { type: 'button', class: 'btn', disabled: !state.session?.user }, 'Recover (re-run the in-flight step)');
            let armed = false;
            recover.addEventListener('click', async () => {
                if (!armed) {
                    armed = true;
                    recover.classList.add('confirming');
                    recover.textContent = 'Confirm recovery — only when the orchestrator that ran it is gone';
                    setTimeout(() => {
                        armed = false;
                        recover.classList.remove('confirming');
                        recover.textContent = 'Recover (re-run the in-flight step)';
                    }, 6000);
                    return;
                }
                armed = false;
                recover.disabled = true;
                try {
                    const result = await api(`/api/workflows/${encodeURIComponent(workflow.workflowId)}/recover`, { method: 'POST', body: {} });
                    toast(`Recovery started: ${result.workflowId} is ${result.status}.`);
                    await refresh();
                } catch (error) {
                    toast(`Recovery failed: ${error.message}`, 'error');
                }
            });
            panel.append(h('p', { class: 'note' }, recover));
        }
        panel.append(h('h3', {}, 'History'));
        const history = h('ol', { class: 'history' });
        for (const entry of workflow.history.slice().reverse()) history.append(h('li', {}, h('time', { datetime: entry.at }, fmt.time(entry.at)), h('span', {}, `${entry.step ? `${entry.step} · ` : ''}${entry.event}${entry.detail ? ` — ${entry.detail}` : ''}`)));
        panel.append(history);
        const outputs = Object.entries(workflow.outputs || {});
        if (outputs.length) {
            panel.append(h('h3', {}, 'Step outputs'));
            for (const [step, output] of outputs) panel.append(h('details', { class: 'json' }, h('summary', {}, step), h('pre', {}, jsonPreview(output))));
        }
        if (workflow.input !== undefined) panel.append(h('details', { class: 'json' }, h('summary', {}, 'Input'), h('pre', {}, jsonPreview(workflow.input))));
        drawCharts(panel);
    }
    function jsonPreview(value) {
        const text = JSON.stringify(value, null, 2) || 'undefined';
        return text.length > 40_000 ? `${text.slice(0, 40_000)}\n… (${fmt.int(text.length)} characters, truncated)` : text;
    }

    // ------------------------------------------------------------------ routing & refresh
    function route() {
        const match = /^#\/(approvals|observation|workflows)(?:\/(.+))?$/.exec(location.hash);
        state.view = match ? match[1] : 'approvals';
        const id = match && match[2] ? decodeURIComponent(match[2]) : null;
        if (state.view === 'approvals' && id) state.selectedApprovalId = id;
        if (state.view === 'workflows' && id && id !== state.selectedWorkflowId) {
            state.selectedWorkflowId = id;
            loadWorkflowDetail();
        }
        for (const section of document.querySelectorAll('.view')) section.hidden = section.id !== `view-${state.view}`;
        for (const tab of document.querySelectorAll('.tab')) {
            if (tab.dataset.view === state.view) tab.setAttribute('aria-current', 'page');
            else tab.removeAttribute('aria-current');
        }
        if (state.view === 'approvals') {
            renderQueue();
            renderApprovalDetail();
            renderDecisions();
        } else if (state.view === 'observation') renderObservation();
        else {
            renderWorkflows();
            renderWorkflowDetail();
        }
        refresh();
    }

    let pendingRefresh = false;
    async function refresh() {
        if (state.busy) {
            pendingRefresh = true;
            return;
        }
        state.busy = true;
        renderRefreshStatus();
        document.body.classList.add('refreshing');
        const results = await Promise.allSettled([
            api('/api/session'),
            api('/api/approvals'),
            state.view === 'approvals' ? api('/api/decisions') : Promise.resolve(null),
            state.view !== 'approvals' ? api('/api/workflows') : Promise.resolve(null),
            state.view === 'observation' ? api('/api/observation') : Promise.resolve(null)
        ]);
        const [session, approvals, decisions, workflows, observation] = results;
        let reachable = false;
        if (session.status === 'fulfilled') {
            state.session = session.value;
            reachable = true;
        }
        if (approvals.status === 'fulfilled') {
            state.approvals = approvals.value.pending;
            state.approvalsError = null;
        } else state.approvalsError = describeError(approvals.reason, 'orchestrator');
        if (decisions.status === 'fulfilled' && decisions.value) state.decisions = decisions.value.decisions;
        if (workflows.status === 'fulfilled' && workflows.value) {
            state.workflows = workflows.value.workflows;
            state.byStatus = workflows.value.byStatus;
            state.workflowsError = null;
        } else if (workflows.status === 'rejected') state.workflowsError = describeError(workflows.reason, 'orchestrator');
        if (observation.status === 'fulfilled' && observation.value) {
            state.observation = observation.value;
            state.observationError = null;
        } else if (observation.status === 'rejected') state.observationError = describeError(observation.reason, 'console');
        state.stale = !reachable;
        if (reachable) state.lastRefresh = new Date().toISOString();
        state.busy = false;
        document.body.classList.remove('refreshing');
        if (pendingRefresh) {
            pendingRefresh = false;
            return refresh();
        }
        renderSession();
        renderBadge();
        renderRefreshStatus();
        if (state.view === 'approvals') {
            renderQueue();
            renderApprovalDetail();
            renderDecisions();
        } else if (state.view === 'observation') renderObservation();
        else {
            renderWorkflows();
            if (state.selectedWorkflowId) await loadWorkflowDetail();
        }
        schedule();
    }
    function describeError(error, who) {
        if (!error) return 'unknown error';
        if (error.status === 401) return 'Not signed in.';
        if (error.status === 502 || error.status === 503 || error.status === 504 || error.code === 'REMOTE_CALL_FAILED' || /fetch failed|ECONNREFUSED|timeout/i.test(error.message)) return `The ${who} is not answering (${error.message}).`;
        return error.message;
    }
    function schedule() {
        clearTimeout(timer);
        if (state.refreshMs > 0 && document.visibilityState === 'visible') timer = setTimeout(refresh, state.refreshMs);
    }

    // ------------------------------------------------------------------ wiring
    function bindFilters(formId, target, render) {
        const form = $(formId);
        form.addEventListener('input', () => {
            for (const element of form.elements) if (element.name && element.name in target) target[element.name] = element.value;
            render();
        });
        form.addEventListener('submit', (event) => event.preventDefault());
    }
    bindFilters('#approval-filters', state.filters.approvals, () => {
        renderQueue();
        renderApprovalDetail();
    });
    bindFilters('#workflow-filters', state.filters.workflows, renderWorkflows);
    $('#observation-filters').addEventListener('input', (event) => {
        const form = event.currentTarget;
        state.refreshMs = Number(form.elements.refresh.value);
        state.tables = form.elements.tables.checked;
        renderObservation();
        schedule();
    });
    $('#observation-filters').addEventListener('submit', (event) => event.preventDefault());
    $('#refresh-now').addEventListener('click', () => refresh());
    const themeSelect = $('#theme-select');
    themeSelect.value = readTheme();
    applyTheme(themeSelect.value);
    themeSelect.addEventListener('change', () => applyTheme(themeSelect.value));
    window.addEventListener('hashchange', route);
    document.addEventListener('visibilitychange', () => {
        if (document.visibilityState === 'visible') refresh();
        else clearTimeout(timer);
    });
    document.addEventListener('scroll', hideTooltip, true);
    let resizeTimer = null;
    window.addEventListener('resize', () => {
        clearTimeout(resizeTimer);
        resizeTimer = setTimeout(() => drawCharts(document), 150);
    });
    ticker = setInterval(renderRefreshStatus, 5000);
    void ticker;
    route();
})();
