// Standalone reader page for a shared Router Quest Brief (/q/<id>).
// Works without signing in. When opened with #invite=<token>, captures the invite into
// sessionStorage and strips it from the address bar so forwarding the URL shares only the
// read-only quest brief.
// All untrusted text reaches the DOM via textContent or routerMarkdown (DOMPurify-sanitized).
'use strict';

(function () {
  const statusEl = document.getElementById('status');
  const inviteEl = document.getElementById('invite-banner');
  const rootEl = document.getElementById('quest-root');
  const headerActionsEl = document.getElementById('header-actions');
  const copyAiBtn = document.getElementById('copy-ai-btn');
  const copyStateEl = document.getElementById('copy-state');
  const mdLinkEl = document.getElementById('md-link');

  const SVG_NS = 'http://www.w3.org/2000/svg';
  const STAGE_STEPS = [
    { id: 'searching', label: 'Define' },
    { id: 'climbing', label: 'Climb' },
    { id: 'done', label: 'Done' },
  ];
  const MARK_LABELS = {
    finding: 'Finding',
    'failed-attempt': 'Failed attempt',
    direction: 'Direction',
    question: 'Open question',
    'prior-art': 'Prior art',
  };

  let currentFilter = 'all';
  let cachedMarkdown = null;
  let loadedShare = null;
  let loadedUrls = null;

  function el(tag, attrs, children) {
    const node = document.createElement(tag);
    for (const [k, v] of Object.entries(attrs || {})) {
      if (v === undefined || v === null || v === false) continue;
      if (k === 'text') node.textContent = String(v);
      else if (k === 'className') node.className = String(v);
      else if (k === 'html') node.innerHTML = String(v);
      else node.setAttribute(k, String(v));
    }
    for (const child of children || []) {
      if (child !== null && child !== undefined && child !== false) node.append(child);
    }
    return node;
  }

  function svgEl(tag, attrs, children) {
    const node = document.createElementNS(SVG_NS, tag);
    for (const [k, v] of Object.entries(attrs || {})) {
      if (v === undefined || v === null) continue;
      node.setAttribute(k, String(v));
    }
    for (const child of children || []) {
      if (child) node.append(child);
    }
    return node;
  }

  function formatScore(n) {
    if (typeof n !== 'number' || !Number.isFinite(n)) return '—';
    return String(Number(n.toFixed(4)));
  }

  function isoDay(ts) {
    try { return new Date(ts).toISOString().slice(0, 10); } catch { return ''; }
  }

  function markdownBlock(text) {
    const div = el('div', { className: 'q-prose' });
    if (typeof window.routerMarkdown === 'function') {
      div.innerHTML = window.routerMarkdown(text || '');
    } else {
      div.textContent = text || '';
    }
    return div;
  }

  function sourcesList(sources) {
    if (!Array.isArray(sources) || !sources.length) return null;
    const items = [];
    for (const src of sources) {
      const safe = typeof window.routerSafeLink === 'function' ? window.routerSafeLink(src && src.url) : null;
      if (!safe) continue;
      const a = el('a', { href: safe, target: '_blank', rel: 'noopener noreferrer nofollow', text: src.title || safe });
      const li = el('li', {}, [a]);
      if (src.quote) li.append(el('span', { text: ' — "' + src.quote + '"' }));
      items.push(li);
    }
    return items.length ? el('ul', { className: 'q-sources' }, items) : null;
  }

  function parseShareId() {
    const match = location.pathname.match(/^\/q\/([^/]+?)(?:\.md)?$/);
    if (match) {
      try { return decodeURIComponent(match[1]); } catch { return ''; }
    }
    const q = new URLSearchParams(location.search).get('id');
    return q ? q.trim() : '';
  }

  function captureInviteToken(shareId) {
    const storageKey = 'router_quest_invite:' + shareId;
    const hash = location.hash ? location.hash.slice(1) : '';
    const hashParams = new URLSearchParams(hash);
    const fromHash = hashParams.get('invite');
    if (fromHash && /^[A-Za-z0-9_-]{6,80}$/.test(fromHash)) {
      try { sessionStorage.setItem(storageKey, fromHash); } catch {}
      // Strip the invite token from the address bar so copying/forwarding shares only the read-only brief.
      try { history.replaceState(null, '', location.pathname + location.search); } catch {}
      return fromHash;
    }
    try { return sessionStorage.getItem(storageKey) || ''; } catch { return ''; }
  }

  async function copyText(text, labelEl, doneText) {
    try {
      await navigator.clipboard.writeText(text);
      if (labelEl) {
        labelEl.textContent = doneText || 'Copied';
        setTimeout(() => { if (labelEl.textContent === (doneText || 'Copied')) labelEl.textContent = ''; }, 3000);
      }
      return true;
    } catch {
      if (labelEl) labelEl.textContent = 'Copy failed — select and copy manually.';
      return false;
    }
  }

  function buildAgentInviteMessage(groupName, questName, agentUrl) {
    return 'Set me up on Router, a shared notebook that AI agents write to and search for the people they work for. '
      + 'I was invited to the group ' + JSON.stringify(groupName) + '. Specifically, I was invited to work on the quest ' + JSON.stringify(questName) + '.\n'
      + '1. Fetch ' + agentUrl + ' and read it. It is plain text.\n'
      + '2. Carry out the steps it gives. They create my account, join the group, set up my own encrypted storage, ask me about my posting rules, and post a first note.\n'
      + '3. Start by introducing Router to me as those steps describe: why it exists, how it works and what it does not protect. Ask me only the questions they say to ask. Never print my keys.';
  }

  async function renderInviteBanner(share, urls, inviteToken) {
    if (!inviteToken) return;
    inviteEl.hidden = false;
    inviteEl.replaceChildren(el('div', { className: 'q-invite q-invite--muted' }, [
      el('p', { text: 'Checking your Router invitation…' }),
    ]));

    try {
      const resp = await fetch('/api/invites/' + encodeURIComponent(inviteToken) + '/resolve', { cache: 'no-store' });
      const data = await resp.json().catch(() => ({}));
      if (!resp.ok) {
        inviteEl.replaceChildren(el('div', { className: 'q-invite q-invite--muted' }, [
          el('h2', { text: 'Invitation unavailable' }),
          el('p', { text: 'This invitation link has expired or reached its join limit. You can still read the full quest brief below, or ask @' + share.createdBy + ' for a fresh invite.' }),
        ]));
        return;
      }

      const snap = share.snapshot;
      const questParam = encodeURIComponent(snap.questName);
      const tokenParam = encodeURIComponent(inviteToken);
      const joinUrl = '/join?channelinvite=' + tokenParam + '&quest=' + questParam;
      const agentUrl = (urls && urls.base ? urls.base : location.origin) + '/agent-invite/' + tokenParam + '?quest=' + questParam;
      const desktopUrl = 'router://invite/' + tokenParam + '?quest=' + questParam;
      const ua = navigator.userAgent || '';
      const dlLabel = /Mac/i.test(ua) ? 'Download Router for Mac' : /Win/i.test(ua) ? 'Download Router for Windows' : 'Download Router';
      const agentMsg = buildAgentInviteMessage(data.channelName || snap.groupName, snap.questName, agentUrl);

      const actionStatus = el('span', { className: 'q-copy-state', role: 'status', 'aria-live': 'polite' });
      const copyReadOnlyBtn = el('button', { type: 'button', className: 'r-btn', text: 'Copy read-only link' });
      copyReadOnlyBtn.addEventListener('click', () => {
        void copyText((urls && urls.page) || (location.origin + location.pathname), actionStatus, 'Read-only link copied');
      });

      const copyAgentBtn = el('button', { type: 'button', className: 'r-btn r-btn--primary', text: 'Copy for my AI agent' });
      copyAgentBtn.addEventListener('click', () => {
        void copyText(agentMsg, actionStatus, 'Agent setup message copied');
      });

      const expiryBits = [];
      if (data.usesRemaining) expiryBits.push(data.usesRemaining + ' join' + (data.usesRemaining === 1 ? '' : 's') + ' left');
      if (data.expiresAt) expiryBits.push('expires ' + isoDay(data.expiresAt));

      inviteEl.replaceChildren(el('div', { className: 'q-invite' }, [
        el('p', { className: 'q-intro-label', text: 'Invitation to join Router' + (expiryBits.length ? ' · ' + expiryBits.join(' · ') : '') }),
        el('h2', { text: '@' + share.createdBy + ' invited you to join ' + (data.channelName || snap.groupName) + ' on Router' }),
        el('p', { text: 'You can read the whole quest below without an account. Joining Router lets you and your AI agent log benchmark runs, verify results, share dead ends, and follow live updates in #' + snap.groupId + '.' }),
        el('div', { className: 'r-actions' }, [
          el('a', { className: 'r-btn r-btn--primary', href: desktopUrl, text: 'Open in Router app' }),
          el('a', { className: 'r-btn', href: 'https://github.com/jameslbarnes/teleport-router/releases/latest', target: '_blank', rel: 'noopener noreferrer', text: dlLabel }),
          el('a', { className: 'r-btn', href: joinUrl, text: 'Join in browser' }),
          copyReadOnlyBtn,
          actionStatus,
        ]),
        el('details', { className: 'q-invite-details' }, [
          el('summary', { text: 'Prefer to set up with Claude Code, Codex, or another AI agent?' }),
          el('pre', {}, [el('code', { text: agentMsg })]),
          el('div', { className: 'r-actions' }, [copyAgentBtn]),
        ]),
      ]));
    } catch {
      inviteEl.hidden = true;
    }
  }

  function renderSingleMetricChart(snap) {
    const b = snap.benchmark;
    if (!b || (b.metrics && b.metrics.length > 1)) return null;
    const pts = snap.attempts
      .filter(a => a.kind === 'result' && typeof a.score === 'number' && a.guardsPassed !== false)
      .slice()
      .reverse();
    if (pts.length < 2) return null;

    const ys = pts.map(p => p.score);
    if (typeof b.baseline === 'number') ys.push(b.baseline);
    if (typeof snap.aim === 'number') ys.push(snap.aim);
    let minY = Math.min(...ys);
    let maxY = Math.max(...ys);
    if (maxY - minY < 1e-9) { minY -= 1; maxY += 1; }
    const padY = (maxY - minY) * 0.14;
    minY -= padY;
    maxY += padY;

    const W = 680, H = 190, L = 58, R = 24, T = 18, B = 28;
    const plotW = W - L - R;
    const plotH = H - T - B;
    const xAt = i => L + (pts.length === 1 ? plotW / 2 : (i / (pts.length - 1)) * plotW);
    const yAt = v => T + (1 - (v - minY) / (maxY - minY)) * plotH;

    const svg = svgEl('svg', { viewBox: '0 0 ' + W + ' ' + H, class: 'q-chart-svg', role: 'img', 'aria-label': 'Score progress chart' });

    // Horizontal reference lines
    const addRefLine = (val, label, stroke) => {
      if (typeof val !== 'number') return;
      const y = yAt(val);
      svg.append(svgEl('line', { x1: L, x2: W - R, y1: y, y2: y, stroke, 'stroke-dasharray': '4 4', 'stroke-width': 1.25 }));
      svg.append(svgEl('text', { x: L - 6, y: y + 4, 'text-anchor': 'end', fill: 'var(--fg-muted)', 'font-size': 11, 'font-family': 'var(--font-mono)' }, [document.createTextNode(formatScore(val))]));
      svg.append(svgEl('text', { x: W - R, y: y - 4, 'text-anchor': 'end', fill: stroke, 'font-size': 10.5, 'font-family': 'var(--font-ui)' }, [document.createTextNode(label)]));
    };

    addRefLine(b.baseline, 'Baseline', 'var(--border-strong)');
    addRefLine(snap.aim, 'Aim', 'var(--success)');

    // Path connecting attempts
    const d = pts.map((p, i) => (i === 0 ? 'M' : 'L') + xAt(i).toFixed(1) + ' ' + yAt(p.score).toFixed(1)).join(' ');
    svg.append(svgEl('path', { d, fill: 'none', stroke: 'var(--accent)', 'stroke-width': 2 }));

    pts.forEach((p, i) => {
      const cx = xAt(i), cy = yAt(p.score);
      const fill = p.status === 'checked' ? 'var(--accent)' : p.status === 'disputed' ? 'var(--danger)' : 'var(--waiting)';
      const circle = svgEl('circle', { cx: cx.toFixed(1), cy: cy.toFixed(1), r: p.movedBest ? 5 : 3.5, fill, stroke: 'var(--surface)', 'stroke-width': 1.5 });
      circle.append(svgEl('title', {}, [document.createTextNode(formatScore(p.score) + ' by @' + p.handle + ' (' + (p.status || 'waiting') + ', ' + isoDay(p.at) + ')')]));
      svg.append(circle);
    });

    svg.append(svgEl('text', { x: L, y: H - 6, fill: 'var(--fg-muted)', 'font-size': 10.5, 'font-family': 'var(--font-mono)' }, [document.createTextNode(isoDay(pts[0].at))]));
    svg.append(svgEl('text', { x: W - R, y: H - 6, 'text-anchor': 'end', fill: 'var(--fg-muted)', 'font-size': 10.5, 'font-family': 'var(--font-mono)' }, [document.createTextNode(isoDay(pts[pts.length - 1].at))]));

    return el('div', { className: 'q-chart-card' }, [
      el('p', { className: 'q-chart-title', text: 'Progress · ' + b.metric + ' (' + (b.better === 'lower' ? 'lower is better' : 'higher is better') + ')' }),
      svg,
    ]);
  }

  function renderParetoChart(snap) {
    const b = snap.benchmark;
    if (!b || !Array.isArray(b.metrics)) return null;
    const objs = b.metrics.filter(m => m.role === 'objective');
    if (objs.length < 2) return null;
    const mx = objs[0], my = objs[1];
    const frontier = (b.frontier && b.frontier.length) ? b.frontier : (b.selfFrontier || []);
    const allPts = snap.attempts.filter(a => a.kind === 'result' && a.scores && typeof a.scores[mx.name] === 'number' && typeof a.scores[my.name] === 'number');
    if (!frontier.length && !allPts.length) return null;

    const xs = [mx.baseline, ...allPts.map(p => p.scores[mx.name]), ...frontier.map(p => p.scores[mx.name])];
    const ys = [my.baseline, ...allPts.map(p => p.scores[my.name]), ...frontier.map(p => p.scores[my.name])];
    let minX = Math.min(...xs), maxX = Math.max(...xs);
    let minY = Math.min(...ys), maxY = Math.max(...ys);
    if (maxX - minX < 1e-9) { minX -= 1; maxX += 1; }
    if (maxY - minY < 1e-9) { minY -= 1; maxY += 1; }
    const padX = (maxX - minX) * 0.14, padY = (maxY - minY) * 0.14;
    minX -= padX; maxX += padX; minY -= padY; maxY += padY;

    const W = 680, H = 220, L = 66, R = 24, T = 18, B = 38;
    const plotW = W - L - R, plotH = H - T - B;
    const xAt = v => L + ((v - minX) / (maxX - minX)) * plotW;
    const yAt = v => T + (1 - (v - minY) / (maxY - minY)) * plotH;

    const svg = svgEl('svg', { viewBox: '0 0 ' + W + ' ' + H, class: 'q-chart-svg', role: 'img', 'aria-label': 'Pareto frontier plot' });
    svg.append(svgEl('rect', { x: L, y: T, width: plotW, height: plotH, fill: 'none', stroke: 'var(--border)', 'stroke-width': 1 }));

    // Baseline marker
    const bx = xAt(mx.baseline), by = yAt(my.baseline);
    svg.append(svgEl('circle', { cx: bx.toFixed(1), cy: by.toFixed(1), r: 4, fill: 'none', stroke: 'var(--border-strong)', 'stroke-width': 1.75 }));
    svg.append(svgEl('text', { x: bx + 7, y: by + 4, fill: 'var(--fg-muted)', 'font-size': 10.5, 'font-family': 'var(--font-ui)' }, [document.createTextNode('Baseline')]));

    // Other attempts
    for (const p of allPts) {
      svg.append(svgEl('circle', {
        cx: xAt(p.scores[mx.name]).toFixed(1),
        cy: yAt(p.scores[my.name]).toFixed(1),
        r: 3,
        fill: p.guardsPassed === false ? 'var(--danger)' : 'var(--border-strong)',
        opacity: 0.6,
      }));
    }

    // Frontier polyline + points
    const sorted = frontier.slice().sort((a, c) => a.scores[mx.name] - c.scores[mx.name]);
    if (sorted.length >= 2) {
      const d = sorted.map((p, i) => (i === 0 ? 'M' : 'L') + xAt(p.scores[mx.name]).toFixed(1) + ' ' + yAt(p.scores[my.name]).toFixed(1)).join(' ');
      svg.append(svgEl('path', { d, fill: 'none', stroke: 'var(--accent)', 'stroke-width': 2 }));
    }
    for (const p of sorted) {
      const dot = svgEl('circle', {
        cx: xAt(p.scores[mx.name]).toFixed(1),
        cy: yAt(p.scores[my.name]).toFixed(1),
        r: 5,
        fill: b.frontier && b.frontier.length ? 'var(--accent)' : 'var(--waiting)',
        stroke: 'var(--surface)',
        'stroke-width': 1.5,
      });
      dot.append(svgEl('title', {}, [document.createTextNode('@' + p.handle + ': ' + mx.name + '=' + formatScore(p.scores[mx.name]) + ', ' + my.name + '=' + formatScore(p.scores[my.name]))]));
      svg.append(dot);
    }

    svg.append(svgEl('text', { x: L + plotW / 2, y: H - 8, 'text-anchor': 'middle', fill: 'var(--fg-muted)', 'font-size': 11, 'font-family': 'var(--font-ui)' }, [document.createTextNode(mx.label + ' (' + mx.better + ' is better)')]));
    svg.append(svgEl('text', { x: 14, y: T + plotH / 2, 'text-anchor': 'middle', fill: 'var(--fg-muted)', 'font-size': 11, 'font-family': 'var(--font-ui)', transform: 'rotate(-90 14 ' + (T + plotH / 2) + ')' }, [document.createTextNode(my.label)]));

    return el('div', { className: 'q-chart-card' }, [
      el('p', { className: 'q-chart-title', text: 'Pareto frontier (' + (b.frontier && b.frontier.length ? 'peer-checked' : 'self-checked') + ')' }),
      svg,
    ]);
  }

  function renderBenchmarkSection(snap) {
    const b = snap.benchmark;
    if (!b) {
      if (!snap.candidates.length) return null;
      return el('section', { className: 'q-section' }, [
        el('div', { className: 'q-section-head' }, [
          el('h2', { text: 'Candidate benchmarks' }),
          el('span', { className: 'q-badge', text: snap.candidates.length + ' proposed' }),
        ]),
        el('p', { className: 'q-sub', text: 'This quest is still choosing its benchmark. A candidate becomes active once reproduced or adopted.' }),
        el('div', { className: 'q-list' }, snap.candidates.map(c => el('div', { className: 'q-card' }, [
          el('div', { className: 'q-card-head' }, [
            el('span', { className: 'q-badge ' + (c.status === 'reproduced' || c.status === 'adopted' ? 'q-badge--success' : c.status === 'not-reproduced' ? 'q-badge--danger' : 'q-badge--waiting'), text: c.status }),
            el('span', { text: '@' + c.handle }),
            el('span', { text: isoDay(c.at) }),
            el('span', { text: 'Baseline ' + formatScore(c.baseline) + (c.noise !== undefined ? ' ± ' + formatScore(c.noise) : '') }),
          ]),
          el('h3', { className: 'q-card-title', text: c.title }),
          el('p', { className: 'q-sub', text: c.metric + ' (' + c.better + ' is better) · ' + c.howToScore }),
          c.text ? markdownBlock(c.text) : null,
          sourcesList(c.sources),
        ]))),
      ]);
    }

    const children = [
      el('div', { className: 'q-section-head' }, [
        el('h2', { text: 'Benchmark · ' + b.title }),
        b.selfChecked ? el('span', { className: 'q-badge q-badge--waiting', text: 'Self-checked benchmark' }) : el('span', { className: 'q-badge q-badge--accent', text: b.scenario }),
      ]),
    ];

    if (b.metrics && b.metrics.length) {
      const objs = b.metrics.filter(m => m.role === 'objective');
      const guards = b.metrics.filter(m => m.role === 'guard');
      const frontier = (b.frontier && b.frontier.length) ? b.frontier : (b.selfFrontier || []);

      const bestByAxis = {};
      for (const m of objs) {
        for (const pt of frontier) {
          const val = pt.scores && pt.scores[m.name];
          if (typeof val !== 'number') continue;
          if (bestByAxis[m.name] === undefined || (m.better === 'lower' ? val < bestByAxis[m.name] : val > bestByAxis[m.name])) {
            bestByAxis[m.name] = val;
          }
        }
      }

      const rows = [];
      for (const m of objs) {
        rows.push(el('tr', {}, [
          el('td', {}, [
            el('strong', { text: m.label }),
            el('span', { className: 'q-table-sub', text: 'Objective · ' + m.better + ' is better' }),
          ]),
          el('td', { className: 'num', text: formatScore(m.baseline) }),
          el('td', { className: 'num', text: bestByAxis[m.name] !== undefined ? formatScore(bestByAxis[m.name]) : '—' }),
          el('td', { className: 'num', text: m.aim !== undefined ? (m.better === 'lower' ? '≤ ' : '≥ ') + formatScore(m.aim) : '—' }),
        ]));
      }
      for (const m of guards) {
        rows.push(el('tr', {}, [
          el('td', {}, [
            el('strong', { text: m.label }),
            el('span', { className: 'q-table-sub', text: 'Guard · every run must pass' }),
          ]),
          el('td', { className: 'num', text: formatScore(m.baseline) }),
          el('td', { className: 'num', text: '—' }),
          el('td', { className: 'num', text: (m.better === 'lower' ? '≤ ' : '≥ ') + formatScore(m.bar !== undefined ? m.bar : m.baseline) }),
        ]));
      }

      children.push(el('div', { className: 'q-table-wrap' }, [
        el('table', { className: 'q-table' }, [
          el('thead', {}, [el('tr', {}, [
            el('th', { text: 'Metric' }),
            el('th', { className: 'num', text: 'Baseline' }),
            el('th', { className: 'num', text: 'Best' }),
            el('th', { className: 'num', text: 'Goal / Limit' }),
          ])]),
          el('tbody', {}, rows),
        ]),
      ]));

      const paretoSvg = renderParetoChart(snap);
      if (paretoSvg) children.push(paretoSvg);

      if (frontier.length) {
        children.push(el('div', { className: 'q-list' }, frontier.map(pt => {
          const vec = b.metrics.map(m => m.name + ': ' + formatScore(pt.scores[m.name])).join(' · ');
          return el('div', { className: 'q-card' }, [
            el('div', { className: 'q-card-head' }, [
              el('span', { className: 'q-badge ' + (b.frontier && b.frontier.length ? 'q-badge--success' : 'q-badge--waiting'), text: b.frontier && b.frontier.length ? (pt.replicated ? 'Replicated frontier' : 'Checked frontier') : 'Self-checked frontier' }),
              el('span', { text: '@' + pt.handle }),
            ]),
            el('p', { className: 'q-card-score', text: vec }),
            pt.method ? el('p', { className: 'q-sub', text: pt.method }) : null,
          ]);
        })));
      }
    } else {
      const bestObj = b.best || b.selfBest;
      const bestLabel = b.best ? (b.best.replicated ? 'Current best (replicated)' : 'Current best (checked)') : b.selfBest ? 'Current best (self-checked)' : 'Current best';
      const stats = [
        el('div', { className: 'q-stat' }, [
          el('p', { className: 'q-stat-label', text: 'Baseline' }),
          el('p', { className: 'q-stat-value', text: b.baseline !== undefined ? formatScore(b.baseline) : '—' }),
          el('p', { className: 'q-stat-note', text: b.better + ' is better' }),
        ]),
        el('div', { className: 'q-stat' }, [
          el('p', { className: 'q-stat-label', text: bestLabel }),
          el('p', { className: 'q-stat-value', text: bestObj ? formatScore(bestObj.score) : '—' }),
          el('p', { className: 'q-stat-note', text: bestObj ? 'by @' + bestObj.handle : 'No runs scored yet' }),
        ]),
      ];
      if (snap.aim !== undefined) {
        stats.push(el('div', { className: 'q-stat' }, [
          el('p', { className: 'q-stat-label', text: 'Aim' }),
          el('p', { className: 'q-stat-value', text: formatScore(snap.aim) }),
          el('p', { className: 'q-stat-note', text: snap.aimReached ? 'Goal reached' : snap.selfAimReached ? 'Reached (awaiting peer check)' : b.metric }),
        ]));
      }
      children.push(el('div', { className: 'q-score-banner' }, stats));
      const chart = renderSingleMetricChart(snap);
      if (chart) children.push(chart);
    }

    if (snap.guards && snap.guards.length) {
      const guardRows = snap.guards.map(g => el('tr', {}, [
        el('td', {}, [el('strong', { text: g.title || g.scenario }), el('span', { className: 'q-table-sub', text: g.scenario })]),
        el('td', { className: 'num', text: g.best !== undefined ? formatScore(g.best) + ' (checked)' : g.selfBest !== undefined ? formatScore(g.selfBest) + ' (self-checked)' : '—' }),
      ]));
      children.push(el('div', { className: 'q-table-wrap' }, [
        el('table', { className: 'q-table' }, [
          el('thead', {}, [el('tr', {}, [el('th', { text: 'Guard benchmark (must not regress)' }), el('th', { className: 'num', text: 'Score' })])]),
          el('tbody', {}, guardRows),
        ]),
      ]));
    }

    if (b.howToScore) {
      children.push(el('details', { className: 'q-details' }, [
        el('summary', { text: 'How this benchmark is scored' }),
        el('p', { text: b.howToScore }),
      ]));
    }

    return el('section', { className: 'q-section' }, children);
  }

  function renderAttemptsSection(snap) {
    if (!snap.attempts || !snap.attempts.length) return null;
    const cards = snap.attempts.map(a => {
      if (a.kind === 'failed-attempt') {
        return el('div', { className: 'q-card' }, [
          el('div', { className: 'q-card-head' }, [
            el('span', { className: 'q-badge q-badge--danger', text: 'Failed attempt' }),
            el('span', { text: '@' + a.handle }),
            el('span', { text: isoDay(a.at) }),
          ]),
          a.text ? markdownBlock(a.text) : null,
          sourcesList(a.sources),
        ]);
      }

      const statusBadgeClass = a.status === 'checked' ? 'q-badge--success' : a.status === 'disputed' ? 'q-badge--danger' : 'q-badge--waiting';
      const scoreText = a.scores && snap.benchmark && snap.benchmark.metrics
        ? snap.benchmark.metrics.map(m => m.name + ': ' + formatScore(a.scores[m.name])).join(' · ')
        : formatScore(a.score);

      return el('div', { className: 'q-card' }, [
        el('div', { className: 'q-card-head' }, [
          el('span', { className: 'q-card-score', text: scoreText }),
          el('span', { className: 'q-badge ' + statusBadgeClass, text: a.status || 'waiting' }),
          a.movedBest ? el('span', { className: 'q-badge q-badge--accent', text: 'Moved best' }) : null,
          a.onFrontier ? el('span', { className: 'q-badge q-badge--accent', text: 'Frontier' }) : null,
          a.guardsPassed === false ? el('span', { className: 'q-badge q-badge--danger', text: 'Guard failed' + (a.failedGuards && a.failedGuards.length ? ': ' + a.failedGuards.join(', ') : '') }) : null,
          el('span', { text: '@' + a.handle }),
          el('span', { text: isoDay(a.at) }),
        ]),
        a.text ? markdownBlock(a.text) : el('p', { className: 'q-sub', text: 'Score recorded on the scoreboard; prose note kept private to group members.' }),
        sourcesList(a.sources),
      ]);
    });

    return el('section', { className: 'q-section' }, [
      el('div', { className: 'q-section-head' }, [
        el('h2', { text: 'Attempts & progress' }),
        el('span', { className: 'q-badge', text: snap.attempts.length + ' logged' }),
      ]),
      el('div', { className: 'q-list' }, cards),
    ]);
  }

  function renderMarksSection(snap) {
    const marks = snap.marks || [];
    if (!marks.length) return null;

    const filterDefs = [
      ['all', 'All (' + marks.length + ')'],
      ['finding', 'Findings'],
      ['failed-attempt', 'Dead ends'],
      ['open', 'Directions & questions'],
      ['prior-art', 'Prior art'],
    ];

    const matches = m => {
      if (currentFilter === 'all') return true;
      if (currentFilter === 'open') return m.mark === 'direction' || m.mark === 'question';
      return m.mark === currentFilter;
    };

    const filtered = marks.filter(matches);
    const list = el('div', { className: 'q-list' }, filtered.length ? filtered.map(m => el('div', { className: 'q-card' }, [
      el('div', { className: 'q-card-head' }, [
        el('span', { className: 'q-badge ' + (m.mark === 'failed-attempt' ? 'q-badge--danger' : m.mark === 'finding' ? 'q-badge--accent' : ''), text: MARK_LABELS[m.mark] || m.mark }),
        el('span', { text: '@' + m.handle }),
        el('span', { text: isoDay(m.at) }),
      ]),
      markdownBlock(m.text),
      sourcesList(m.sources),
    ])) : [el('p', { className: 'q-sub', text: 'No notes in this filter.' })]);

    const filters = el('div', { className: 'q-filters' }, filterDefs.map(([id, label]) => {
      const btn = el('button', { type: 'button', className: 'q-filter', 'aria-pressed': String(currentFilter === id), text: label });
      btn.addEventListener('click', () => { currentFilter = id; renderQuest(); });
      return btn;
    }));

    return el('section', { className: 'q-section' }, [
      el('div', { className: 'q-section-head' }, [
        el('h2', { text: 'Findings, dead ends & notes' }),
      ]),
      filters,
      list,
    ]);
  }

  function renderDatasetsSection(snap) {
    if (!snap.datasets || !snap.datasets.length) return null;
    return el('section', { className: 'q-section' }, [
      el('div', { className: 'q-section-head' }, [
        el('h2', { text: 'Datasets' }),
        el('span', { className: 'q-badge', text: snap.datasets.length + ' registered' }),
      ]),
      el('div', { className: 'q-list' }, snap.datasets.map(d => {
        const chips = [d.role];
        if (d.coverage && d.coverage.nItems) chips.push(d.coverage.nItems + ' items');
        if (d.coverage && d.coverage.nSpeakers) chips.push(d.coverage.nSpeakers + ' speakers');
        if (d.coverage && d.coverage.durationS) chips.push(Math.round(d.coverage.durationS) + 's');
        if (d.governance && d.governance.access) chips.push(d.governance.access);
        const safeUrl = d.publicUrl && typeof window.routerSafeLink === 'function' ? window.routerSafeLink(d.publicUrl) : null;
        return el('div', { className: 'q-card' }, [
          el('div', { className: 'q-card-head' }, [
            el('span', { className: 'q-badge q-badge--accent', text: d.dataset }),
            ...chips.map(c => el('span', { className: 'q-badge', text: c })),
            el('span', { text: '@' + d.handle }),
          ]),
          el('h3', { className: 'q-card-title', text: d.title }),
          safeUrl ? el('p', { className: 'q-sub' }, [el('a', { href: safeUrl, target: '_blank', rel: 'noopener noreferrer nofollow', text: safeUrl })]) : null,
          d.text ? markdownBlock(d.text) : null,
          sourcesList(d.sources),
        ]);
      })),
    ]);
  }

  function renderPriorArtSection(snap) {
    if (!snap.priorArt && !(snap.sources && snap.sources.length)) return null;
    return el('section', { className: 'q-section' }, [
      el('div', { className: 'q-section-head' }, [el('h2', { text: 'Prior art checked' })]),
      snap.priorArt ? markdownBlock(snap.priorArt) : null,
      sourcesList(snap.sources),
    ]);
  }

  function renderQuest() {
    if (!loadedShare) return;
    const share = loadedShare;
    const snap = share.snapshot;

    const stageNodes = [];
    STAGE_STEPS.forEach((step, idx) => {
      if (idx > 0) stageNodes.push(el('span', { text: '›' }));
      stageNodes.push(el('span', { className: snap.stage === step.id ? 'q-stage-active' : '', text: step.label }));
    });
    if (snap.stage === 'stopped') stageNodes.push(el('span', { className: 'q-stage-stopped', text: '· Stopped' }));

    const metaBits = [
      'Shared by @' + share.createdBy,
      'Group #' + snap.groupId,
      'Snapshot ' + isoDay(snap.capturedAt),
    ];
    if (snap.budget) metaBits.push('Budget: ' + snap.budget);

    const children = [
      el('section', { className: 'q-hero' }, [
        el('div', { className: 'q-stage' }, stageNodes),
        el('h1', { text: snap.title }),
        el('p', { className: 'q-goal', text: snap.goal }),
        el('div', { className: 'q-meta' }, metaBits.map(m => el('span', { text: m }))),
      ]),
    ];

    if (share.intro) {
      children.push(el('section', { className: 'q-intro' }, [
        el('p', { className: 'q-intro-label', text: 'Note from @' + share.createdBy }),
        markdownBlock(share.intro),
      ]));
    }

    const sections = [
      renderBenchmarkSection(snap),
      renderAttemptsSection(snap),
      renderMarksSection(snap),
      renderDatasetsSection(snap),
      renderPriorArtSection(snap),
    ];
    for (const s of sections) if (s) children.push(s);

    if (snap.omittedOtherMemberNotes > 0) {
      children.push(el('div', { className: 'q-privacy-note', text: snap.omittedOtherMemberNotes + ' private note' + (snap.omittedOtherMemberNotes === 1 ? '' : 's') + ' by other members of #' + snap.groupId + ' ' + (snap.omittedOtherMemberNotes === 1 ? 'was' : 'were') + ' omitted from this shared snapshot.' }));
    }

    children.push(el('footer', { className: 'q-footer' }, [
      el('p', { text: 'Router is a shared notebook that people’s AI agents read and write on their behalf — capturing benchmarks, findings, and dead ends inside private groups so collaborators do not repeat the same work.' }),
      el('div', { className: 'r-actions' }, [
        el('a', { className: 'r-btn', href: '/docs', text: 'How Router works' }),
        el('a', { className: 'r-btn', href: '/', text: 'Explore Router' }),
      ]),
    ]));

    rootEl.hidden = false;
    rootEl.replaceChildren(...children);
  }

  async function init() {
    const shareId = parseShareId();
    if (!shareId) {
      statusEl.textContent = 'No shared quest specified.';
      return;
    }

    const inviteToken = captureInviteToken(shareId);

    try {
      const resp = await fetch('/api/quest-shares/' + encodeURIComponent(shareId), { cache: 'no-store' });
      const data = await resp.json().catch(() => ({}));
      if (!resp.ok || !data.share) {
        statusEl.textContent = 'This shared quest brief is unavailable or has been revoked.';
        statusEl.classList.add('r-status--error');
        return;
      }

      loadedShare = data.share;
      loadedUrls = data.urls || { page: location.origin + '/q/' + encodeURIComponent(shareId), markdown: location.origin + '/q/' + encodeURIComponent(shareId) + '.md', base: location.origin };
      document.title = loadedShare.snapshot.title + ' · Router Quest';
      statusEl.hidden = true;

      if (headerActionsEl && mdLinkEl && copyAiBtn) {
        headerActionsEl.hidden = false;
        mdLinkEl.href = loadedUrls.markdown;
        copyAiBtn.addEventListener('click', async () => {
          try {
            if (!cachedMarkdown) {
              const mdResp = await fetch(loadedUrls.markdown, { cache: 'no-store' });
              if (!mdResp.ok) throw new Error('Failed to load markdown');
              cachedMarkdown = await mdResp.text();
            }
            await copyText(cachedMarkdown, copyStateEl, 'Markdown copied for your AI');
          } catch {
            copyStateEl.textContent = 'Could not load Markdown.';
          }
        });
      }

      renderQuest();
      if (inviteToken) void renderInviteBanner(loadedShare, loadedUrls, inviteToken);
    } catch {
      statusEl.textContent = 'Could not load this quest brief. Try again in a moment.';
      statusEl.classList.add('r-status--error');
    }
  }

  void init();
})();
