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
  let currentChartTab = null;
  let cachedMarkdown = null;
  let loadedShare = null;
  let loadedUrls = null;

  const UNIT_SUFFIX_RE = /\s*\((%|ms|s|sec|pts|dB|Hz|MB|GB|KB)\)\s*$/i;

  function metricShortLabel(spec) {
    const raw = (spec && spec.label ? String(spec.label) : '').trim();
    if (raw) {
      const cleaned = raw.replace(UNIT_SUFFIX_RE, '').trim();
      if (cleaned) return cleaned;
      return raw;
    }
    const slug = (spec && spec.name ? String(spec.name) : '').replace(/[-_]+/g, ' ').trim();
    return slug ? slug[0].toUpperCase() + slug.slice(1) : 'Score';
  }

  function metricUnit(spec) {
    const m = (spec && spec.label ? String(spec.label) : '').match(UNIT_SUFFIX_RE);
    return m ? m[1] : '';
  }

  function formatMetricValue(spec, value) {
    const num = formatScore(value);
    const unit = metricUnit(spec);
    if (!unit || num === '—') return num;
    return unit === '%' ? num + '%' : num + ' ' + unit;
  }

  function formatSignedDelta(delta) {
    if (typeof delta !== 'number' || !Number.isFinite(delta) || Math.abs(delta) < 1e-9) return '';
    return (delta > 0 ? '+' : '−') + formatScore(Math.abs(delta));
  }

  function isBetter(candidate, current, better) {
    return better === 'lower' ? candidate < current - 1e-9 : candidate > current + 1e-9;
  }

  function meetsLimit(val, limit, better) {
    return better === 'lower' ? val <= limit + 1e-9 : val >= limit - 1e-9;
  }

  function fmtAxisTick(val, span) {
    const absSpan = Math.abs(span);
    const digits = absSpan >= 20 ? 0 : absSpan >= 2 ? 1 : absSpan >= 0.2 ? 2 : 3;
    return String(Number(val.toFixed(digits)));
  }

  function computeObjectiveRows(snap) {
    const b = snap.benchmark;
    if (!b) return [];
    const declared = Array.isArray(b.metrics) ? b.metrics.filter(m => m.role === 'objective') : [];
    const specs = declared.length ? declared : [{
      name: 'score', label: b.metric, better: b.better, role: 'objective',
      baseline: b.baseline, aim: snap.aim,
    }];
    const validAttempts = (snap.attempts || []).filter(
      a => a.kind === 'result' && a.status !== 'disputed' && a.guardsPassed !== false,
    );
    const checkedAttempts = validAttempts.filter(a => a.status === 'checked');

    return specs.map((spec, idx) => {
      const readVal = a => {
        if (declared.length) {
          const v = a.scores && a.scores[spec.name];
          if (typeof v === 'number' && Number.isFinite(v)) return v;
          if (idx === 0 && typeof a.score === 'number' && Number.isFinite(a.score)) return a.score;
          return undefined;
        }
        return typeof a.score === 'number' && Number.isFinite(a.score) ? a.score : undefined;
      };
      const pickBest = pool => {
        let best = null;
        for (const item of pool) {
          if (typeof item.val !== 'number' || !Number.isFinite(item.val)) continue;
          if (!best || isBetter(item.val, best.val, spec.better)) best = item;
        }
        return best;
      };

      const verifiedPool = [];
      if (declared.length && b.frontier && b.frontier.length) {
        for (const pt of b.frontier) {
          const v = pt.scores && typeof pt.scores[spec.name] === 'number' ? pt.scores[spec.name] : (idx === 0 ? pt.score : undefined);
          if (typeof v === 'number') verifiedPool.push({ val: v, noteId: pt.noteId || '', handle: pt.handle });
        }
      } else if (!declared.length && b.best) {
        verifiedPool.push({ val: b.best.score, noteId: b.best.noteId || '', handle: b.best.handle });
      }
      for (const a of checkedAttempts) {
        const v = readVal(a);
        if (v !== undefined) verifiedPool.push({ val: v, noteId: a.id || '', handle: a.handle });
      }

      let best = pickBest(verifiedPool);
      let verified = !!best;
      if (!best) {
        const selfPool = [];
        if (declared.length && b.selfFrontier && b.selfFrontier.length) {
          for (const pt of b.selfFrontier) {
            const v = pt.scores && typeof pt.scores[spec.name] === 'number' ? pt.scores[spec.name] : (idx === 0 ? pt.score : undefined);
            if (typeof v === 'number') selfPool.push({ val: v, noteId: pt.noteId || '', handle: pt.handle });
          }
        } else if (!declared.length && b.selfBest) {
          selfPool.push({ val: b.selfBest.score, noteId: b.selfBest.noteId || '', handle: b.selfBest.handle });
        }
        for (const a of validAttempts) {
          const v = readVal(a);
          if (v !== undefined) selfPool.push({ val: v, noteId: a.id || '', handle: a.handle });
        }
        best = pickBest(selfPool);
        verified = false;
      }

      const baseline = typeof spec.baseline === 'number' ? spec.baseline : undefined;
      const goal = typeof spec.aim === 'number' ? spec.aim : (idx === 0 && typeof snap.aim === 'number' ? snap.aim : undefined);
      const current = best ? best.val : undefined;
      const delta = current !== undefined && baseline !== undefined ? current - baseline : undefined;
      const improved = current !== undefined && baseline !== undefined ? isBetter(current, baseline, spec.better) : false;
      const goalMet = current !== undefined && goal !== undefined ? meetsLimit(current, goal, spec.better) : false;
      let progress;
      if (baseline !== undefined && goal !== undefined && Math.abs(goal - baseline) > 1e-9) {
        const raw = current === undefined ? 0 : (spec.better === 'lower' ? (baseline - current) / (baseline - goal) : (current - baseline) / (goal - baseline));
        progress = Math.max(0, Math.min(1, raw));
      }
      return { spec, baseline, current, verified, goal, delta, improved, goalMet, progress, bestNoteId: best ? best.noteId : '' };
    });
  }

  function computeGuardRows(snap) {
    const b = snap.benchmark;
    if (!b || !Array.isArray(b.metrics)) return [];
    const guards = b.metrics.filter(m => m.role === 'guard');
    if (!guards.length) return [];
    const scored = (snap.attempts || []).filter(a => a.kind === 'result' && a.status !== 'disputed' && a.scores);
    const frontier = (b.frontier && b.frontier.length) ? b.frontier : (b.selfFrontier || []);
    const primaryPt = frontier[0];
    return guards.map(spec => {
      const limit = spec.bar !== undefined ? spec.bar : spec.baseline;
      let passedRuns = 0, totalRuns = 0;
      for (const a of scored) {
        const v = a.scores[spec.name];
        if (typeof v !== 'number' || !Number.isFinite(v)) continue;
        totalRuns++;
        if (meetsLimit(v, limit, spec.better)) passedRuns++;
      }
      let current;
      if (primaryPt && primaryPt.scores && typeof primaryPt.scores[spec.name] === 'number') {
        current = primaryPt.scores[spec.name];
      } else {
        const latest = scored.find(a => a.guardsPassed !== false && typeof a.scores[spec.name] === 'number') || scored.find(a => typeof a.scores[spec.name] === 'number');
        if (latest) current = latest.scores[spec.name];
      }
      const passing = current !== undefined ? meetsLimit(current, limit, spec.better) : undefined;
      return { spec, baseline: spec.baseline, limit, current, passing, passedRuns, totalRuns };
    });
  }

  function buildMetricPills(metrics, scores, fallbackScore, bestByMetric, noteId, failedGuards, isSelfChecked) {
    const objectives = metrics.filter(m => m.role === 'objective');
    const failedSet = new Set(failedGuards || []);
    const failedSpecs = metrics.filter(m => m.role === 'guard' && failedSet.has(m.name));
    const shown = scores ? [...objectives, ...failedSpecs].filter(m => typeof scores[m.name] === 'number') : [];
    if (!shown.length) {
      return fallbackScore !== undefined ? el('p', { className: 'q-card-score', text: formatScore(fallbackScore) }) : null;
    }
    return el('div', { className: 'q-pills' }, shown.map(m => {
      const val = scores[m.name];
      const isFail = m.role === 'guard' && failedSet.has(m.name);
      const isBest = !isFail && bestByMetric && bestByMetric[m.name] !== undefined && Math.abs(val - bestByMetric[m.name]) < 1e-9;
      const cls = isFail ? 'q-pill q-pill--fail' : isBest ? (isSelfChecked ? 'q-pill q-pill--self-best' : 'q-pill q-pill--best') : 'q-pill';
      return el('span', { className: cls }, [
        el('span', { text: metricShortLabel(m) }),
        el('strong', { text: formatMetricValue(m, val) }),
      ]);
    }));
  }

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

  function renderObjectiveProgressChart(snap, spec, isPrimary) {
    const b = snap.benchmark;
    if (!b) return null;
    const better = spec ? spec.better : b.better;
    const baseline = spec ? spec.baseline : b.baseline;
    const goal = spec ? (spec.aim !== undefined ? spec.aim : (isPrimary ? snap.aim : undefined)) : snap.aim;
    const shortLabel = spec ? metricShortLabel(spec) : metricShortLabel({ name: 'score', label: b.metric });
    const frontierIds = new Set([
      ...((b.frontier || []).map(p => p.noteId).filter(Boolean)),
      ...((b.selfFrontier || []).map(p => p.noteId).filter(Boolean)),
    ]);

    const rawAttempts = (snap.attempts || [])
      .filter(a => a.kind === 'result' && a.status !== 'disputed')
      .slice()
      .sort((a, c) => (a.at || 0) - (c.at || 0));

    const readVal = a => {
      if (spec) {
        const v = a.scores && a.scores[spec.name];
        if (typeof v === 'number' && Number.isFinite(v)) return v;
        if (isPrimary && typeof a.score === 'number' && Number.isFinite(a.score)) return a.score;
        return undefined;
      }
      return typeof a.score === 'number' && Number.isFinite(a.score) ? a.score : undefined;
    };

    const points = [];
    let runningBest = typeof baseline === 'number' ? baseline : undefined;
    if (typeof baseline === 'number') {
      points.push({ score: baseline, bestSoFar: baseline, isBaseline: true, isNewBest: false, isFrontier: false, guardFailed: false, checked: true, label: 'Baseline' });
    }
    for (const a of rawAttempts) {
      const val = readVal(a);
      if (val === undefined) continue;
      const guardFailed = a.guardsPassed === false;
      let isNewBest = false;
      if (!guardFailed && (runningBest === undefined || isBetter(val, runningBest, better))) {
        runningBest = val;
        isNewBest = true;
      }
      const firstLine = (a.method || (a.text || '').split(/\r?\n/)[0] || 'Scored run').trim().slice(0, 90);
      points.push({
        score: val,
        bestSoFar: runningBest !== undefined ? runningBest : val,
        isBaseline: false,
        isNewBest,
        isFrontier: !guardFailed && (!!a.onFrontier || (a.id && frontierIds.has(a.id))),
        guardFailed,
        checked: a.status === 'checked',
        label: firstLine,
        handle: a.handle,
        at: a.at,
      });
    }
    if (points.length < 2) return null;

    const ys = points.flatMap(p => [p.score, p.bestSoFar]);
    if (typeof goal === 'number') ys.push(goal);
    let minY = Math.min(...ys);
    let maxY = Math.max(...ys);
    if (maxY - minY < 1e-9) { minY -= 1; maxY += 1; }
    const padY = (maxY - minY) * 0.16;
    minY -= padY;
    maxY += padY;
    const span = maxY - minY || 1;

    const W = 680, H = 192, L = 58, R = 84, T = 18, B = 28;
    const plotW = W - L - R;
    const plotH = H - T - B;
    const xAt = i => L + (points.length === 1 ? plotW / 2 : (i / (points.length - 1)) * plotW);
    const yAt = v => T + (1 - (v - minY) / span) * plotH;

    const anyChecked = points.some(p => !p.isBaseline && p.checked && !p.guardFailed);
    const envColor = anyChecked ? 'var(--success)' : 'var(--waiting)';
    const svg = svgEl('svg', { viewBox: '0 0 ' + W + ' ' + H, preserveAspectRatio: 'xMidYMid meet', class: 'q-chart-svg', role: 'img', 'aria-label': shortLabel + ' progress chart' });

    const yTicks = [maxY - padY * 0.4, (minY + maxY) / 2, minY + padY * 0.4];
    for (const tick of yTicks) {
      const ty = yAt(tick);
      svg.append(svgEl('line', { x1: L, x2: W - R, y1: ty, y2: ty, stroke: 'var(--border)', 'stroke-width': 0.9 }));
      svg.append(svgEl('text', { x: L - 8, y: ty + 4, 'text-anchor': 'end', fill: 'var(--fg-muted)', 'font-size': 11, 'font-family': 'var(--font-mono)' }, [document.createTextNode(fmtAxisTick(tick, span))]));
    }
    svg.append(svgEl('line', { x1: L, x2: W - R, y1: H - B, y2: H - B, stroke: 'var(--border)', 'stroke-width': 1 }));

    const aimY = typeof goal === 'number' ? yAt(goal) : null;
    const bestY = runningBest !== undefined ? yAt(runningBest) : null;
    let aimLabelY = aimY;
    let bestLabelY = bestY;
    if (aimLabelY !== null && bestLabelY !== null && Math.abs(aimLabelY - bestLabelY) < 15) {
      if (bestLabelY <= aimLabelY) {
        bestLabelY = Math.max(T + 8, aimLabelY - 15);
        aimLabelY = Math.min(H - B - 2, bestLabelY + 15);
      } else {
        aimLabelY = Math.max(T + 8, bestLabelY - 15);
        bestLabelY = Math.min(H - B - 2, aimLabelY + 15);
      }
    }

    if (aimY !== null) {
      svg.append(svgEl('line', { x1: L, x2: W - R, y1: aimY, y2: aimY, stroke: 'var(--fg-muted)', 'stroke-dasharray': '4 4', 'stroke-width': 1.25 }));
      svg.append(svgEl('text', { x: W - R + 8, y: aimLabelY + 4, fill: 'var(--fg-muted)', 'font-size': 11, 'font-family': 'var(--font-mono)' }, [document.createTextNode('Goal ' + formatScore(goal))]));
    }

    const d = points.map((p, i) => (i === 0 ? 'M' : 'L') + xAt(i).toFixed(1) + ' ' + yAt(p.bestSoFar).toFixed(1)).join(' ');
    svg.append(svgEl('path', { d, fill: 'none', stroke: envColor, 'stroke-width': 2.4, 'stroke-linecap': 'round', 'stroke-linejoin': 'round' }));

    if (bestLabelY !== null && runningBest !== undefined) {
      svg.append(svgEl('text', { x: W - R + 8, y: bestLabelY + 4, fill: envColor, 'font-size': 11.5, 'font-weight': '600', 'font-family': 'var(--font-mono)' }, [document.createTextNode('Best ' + formatScore(runningBest))]));
    }

    points.forEach((p, i) => {
      const cx = xAt(i), cy = yAt(p.score);
      const isHighlight = p.isNewBest || p.isFrontier;
      const r = p.isBaseline ? 3.8 : isHighlight ? 5 : 4;
      const fill = p.isBaseline ? 'var(--fg-muted)' : p.guardFailed ? 'var(--danger)' : isHighlight ? envColor : 'var(--surface)';
      const stroke = p.isBaseline ? 'var(--surface)' : p.guardFailed ? 'var(--surface)' : isHighlight ? 'var(--surface)' : 'var(--fg-muted)';
      const circle = svgEl('circle', { cx: cx.toFixed(1), cy: cy.toFixed(1), r, fill, stroke, 'stroke-width': 1.75 });
      const tip = p.isBaseline
        ? 'Baseline: ' + formatScore(p.score)
        : p.label + ' · ' + formatScore(p.score) + (p.guardFailed ? ' (guard failed)' : p.isFrontier ? ' (frontier)' : p.isNewBest ? ' (new best)' : ' (comparison run)');
      circle.append(svgEl('title', {}, [document.createTextNode(tip)]));
      svg.append(circle);
    });

    const runCount = points.filter(p => !p.isBaseline).length;
    svg.append(svgEl('text', { x: L, y: H - 6, fill: 'var(--fg-muted)', 'font-size': 11, 'font-family': 'var(--font-mono)' }, [document.createTextNode(points[0].isBaseline ? 'Baseline' : 'Run 1')]));
    svg.append(svgEl('text', { x: W - R, y: H - 6, 'text-anchor': 'end', fill: 'var(--fg-muted)', 'font-size': 11, 'font-family': 'var(--font-mono)' }, [document.createTextNode(runCount + ' run' + (runCount === 1 ? '' : 's'))]));

    const hasOther = points.some(p => !p.isBaseline && !p.isNewBest && !p.isFrontier && !p.guardFailed);
    const hasGuardFail = points.some(p => p.guardFailed);
    const legendItems = [
      el('span', { style: 'color:' + envColor, text: '━ Best so far' }),
      hasOther ? el('span', { text: '○ Comparison run' }) : null,
      hasGuardFail ? el('span', { style: 'color:var(--danger)', text: '● Guard failed' }) : null,
    ];

    return el('div', {}, [
      el('div', { className: 'q-chart-head' }, [
        el('p', { className: 'q-chart-title', text: shortLabel + ' (' + (better === 'lower' ? 'lower is better' : 'higher is better') + ')' }),
        el('div', { className: 'q-chart-legend' }, legendItems),
      ]),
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
    const allPts = (snap.attempts || []).filter(a => a.kind === 'result' && a.scores && typeof a.scores[mx.name] === 'number' && typeof a.scores[my.name] === 'number');
    if (!frontier.length && !allPts.length) return null;

    const xs = [mx.baseline, ...allPts.map(p => p.scores[mx.name]), ...frontier.map(p => p.scores[mx.name])];
    const ys = [my.baseline, ...allPts.map(p => p.scores[my.name]), ...frontier.map(p => p.scores[my.name])];
    let minX = Math.min(...xs), maxX = Math.max(...xs);
    let minY = Math.min(...ys), maxY = Math.max(...ys);
    if (maxX - minX < 1e-9) { minX -= 1; maxX += 1; }
    if (maxY - minY < 1e-9) { minY -= 1; maxY += 1; }
    const padX = (maxX - minX) * 0.16, padY = (maxY - minY) * 0.16;
    minX -= padX; maxX += padX; minY -= padY; maxY += padY;
    const spanX = maxX - minX || 1, spanY = maxY - minY || 1;

    const W = 680, H = 228, L = 66, R = 24, T = 18, B = 42;
    const plotW = W - L - R, plotH = H - T - B;
    const xAt = v => L + ((v - minX) / spanX) * plotW;
    const yAt = v => T + (1 - (v - minY) / spanY) * plotH;

    const svg = svgEl('svg', { viewBox: '0 0 ' + W + ' ' + H, preserveAspectRatio: 'xMidYMid meet', class: 'q-chart-svg', role: 'img', 'aria-label': 'Pareto trade-off plot' });
    svg.append(svgEl('rect', { x: L, y: T, width: plotW, height: plotH, fill: 'none', stroke: 'var(--border)', 'stroke-width': 1 }));

    // X & Y numeric ticks
    for (const tick of [minX + padX * 0.5, (minX + maxX) / 2, maxX - padX * 0.5]) {
      const tx = xAt(tick);
      svg.append(svgEl('text', { x: tx, y: H - B + 14, 'text-anchor': 'middle', fill: 'var(--fg-muted)', 'font-size': 10.5, 'font-family': 'var(--font-mono)' }, [document.createTextNode(fmtAxisTick(tick, spanX))]));
    }
    for (const tick of [maxY - padY * 0.5, (minY + maxY) / 2, minY + padY * 0.5]) {
      const ty = yAt(tick);
      svg.append(svgEl('line', { x1: L, x2: W - R, y1: ty, y2: ty, stroke: 'var(--border)', 'stroke-width': 0.75 }));
      svg.append(svgEl('text', { x: L - 8, y: ty + 4, 'text-anchor': 'end', fill: 'var(--fg-muted)', 'font-size': 10.5, 'font-family': 'var(--font-mono)' }, [document.createTextNode(fmtAxisTick(tick, spanY))]));
    }

    const bx = xAt(mx.baseline), by = yAt(my.baseline);
    svg.append(svgEl('circle', { cx: bx.toFixed(1), cy: by.toFixed(1), r: 4, fill: 'none', stroke: 'var(--border-strong)', 'stroke-width': 1.75 }));
    svg.append(svgEl('text', { x: bx + 7, y: by + 4, fill: 'var(--fg-muted)', 'font-size': 10.5, 'font-family': 'var(--font-ui)' }, [document.createTextNode('Baseline')]));

    for (const p of allPts) {
      const dot = svgEl('circle', {
        cx: xAt(p.scores[mx.name]).toFixed(1),
        cy: yAt(p.scores[my.name]).toFixed(1),
        r: 3.5,
        fill: p.guardsPassed === false ? 'var(--danger)' : 'var(--surface)',
        stroke: p.guardsPassed === false ? 'var(--surface)' : 'var(--fg-muted)',
        'stroke-width': 1.4,
      });
      dot.append(svgEl('title', {}, [document.createTextNode(metricShortLabel(mx) + ' ' + formatMetricValue(mx, p.scores[mx.name]) + ' · ' + metricShortLabel(my) + ' ' + formatMetricValue(my, p.scores[my.name]))]));
      svg.append(dot);
    }

    const sorted = frontier.slice().sort((a, c) => a.scores[mx.name] - c.scores[mx.name]);
    const lineColor = b.frontier && b.frontier.length ? 'var(--success)' : 'var(--waiting)';
    if (sorted.length >= 2) {
      const d = sorted.map((p, i) => (i === 0 ? 'M' : 'L') + xAt(p.scores[mx.name]).toFixed(1) + ' ' + yAt(p.scores[my.name]).toFixed(1)).join(' ');
      svg.append(svgEl('path', { d, fill: 'none', stroke: lineColor, 'stroke-width': 2 }));
    }
    for (const p of sorted) {
      const dot = svgEl('circle', {
        cx: xAt(p.scores[mx.name]).toFixed(1),
        cy: yAt(p.scores[my.name]).toFixed(1),
        r: 5,
        fill: lineColor,
        stroke: 'var(--surface)',
        'stroke-width': 1.5,
      });
      dot.append(svgEl('title', {}, [document.createTextNode((p.method || '@' + p.handle) + ': ' + metricShortLabel(mx) + ' ' + formatMetricValue(mx, p.scores[mx.name]) + ', ' + metricShortLabel(my) + ' ' + formatMetricValue(my, p.scores[my.name]))]));
      svg.append(dot);
    }

    svg.append(svgEl('text', { x: L + plotW / 2, y: H - 6, 'text-anchor': 'middle', fill: 'var(--fg-muted)', 'font-size': 11, 'font-family': 'var(--font-ui)' }, [document.createTextNode(mx.label + ' (' + mx.better + ' is better)')]));
    svg.append(svgEl('text', { x: 14, y: T + plotH / 2, 'text-anchor': 'middle', fill: 'var(--fg-muted)', 'font-size': 11, 'font-family': 'var(--font-ui)', transform: 'rotate(-90 14 ' + (T + plotH / 2) + ')' }, [document.createTextNode(my.label)]));

    return el('div', {}, [
      el('div', { className: 'q-chart-head' }, [
        el('p', { className: 'q-chart-title', text: '2D trade-off: ' + metricShortLabel(mx) + ' vs. ' + metricShortLabel(my) }),
        el('div', { className: 'q-chart-legend' }, [
          el('span', { style: 'color:' + lineColor, text: '● Frontier (' + (b.frontier && b.frontier.length ? 'peer-checked' : 'self-checked') + ')' }),
          el('span', { text: '○ Other run' }),
        ]),
      ]),
      svg,
    ]);
  }

  function renderChartCard(snap) {
    const b = snap.benchmark;
    if (!b) return null;
    const objs = Array.isArray(b.metrics) ? b.metrics.filter(m => m.role === 'objective') : [];
    if (!objs.length) {
      const inner = renderObjectiveProgressChart(snap, null, true);
      return inner ? el('div', { className: 'q-chart-card' }, [inner]) : null;
    }

    const tabs = objs.map(m => ({ id: m.name, label: metricShortLabel(m) }));
    if (objs.length >= 2) tabs.push({ id: '__pareto2d', label: '2D trade-off' });
    if (!currentChartTab || !tabs.some(t => t.id === currentChartTab)) {
      currentChartTab = tabs[0].id;
    }

    const body = currentChartTab === '__pareto2d'
      ? renderParetoChart(snap)
      : renderObjectiveProgressChart(snap, objs.find(m => m.name === currentChartTab) || objs[0], currentChartTab === objs[0].name);
    if (!body) return null;

    const tabRow = tabs.length > 1 ? el('div', { className: 'q-chart-tabs' }, tabs.map(t => {
      const btn = el('button', { type: 'button', className: 'q-filter', 'aria-pressed': String(currentChartTab === t.id), text: t.label });
      btn.addEventListener('click', () => { currentChartTab = t.id; renderQuest(); });
      return btn;
    })) : null;

    return el('div', { className: 'q-chart-card' }, [tabRow, body]);
  }

  function renderEvidencePanel(snap) {
    const datasets = snap.datasets || [];
    const b = snap.benchmark;
    if (!datasets.length && !b) return null;

    const evalSets = datasets.filter(d => d.role === 'eval_only' || d.role === 'prospective');
    const activeSets = evalSets.length ? evalSets : datasets;
    const speakerCounts = activeSets.map(d => d.coverage && d.coverage.nSpeakers).filter(n => typeof n === 'number' && n > 0);
    const maxEvalSpeakers = speakerCounts.length ? Math.max(...speakerCounts) : null;
    const minEvalSpeakers = speakerCounts.length ? Math.min(...speakerCounts) : null;
    const anyVerified = !!(b && ((b.frontier && b.frontier.length) || b.best));
    const isPilot = minEvalSpeakers !== null && minEvalSpeakers < 10;

    let levelLabel = 'Early evidence';
    let levelBadgeCls = 'q-badge--waiting';
    let panelCls = 'q-evidence';
    if (isPilot) {
      levelLabel = 'Pilot sample (n = ' + (minEvalSpeakers === maxEvalSpeakers ? minEvalSpeakers : minEvalSpeakers + '–' + maxEvalSpeakers) + ' speakers · underpowered for speaker-level CI)';
    } else if (!anyVerified && b) {
      levelLabel = 'Self-checked (awaiting independent reproduction)';
    } else if (anyVerified && maxEvalSpeakers !== null && maxEvalSpeakers >= 15) {
      levelLabel = 'Multi-speaker verified (' + maxEvalSpeakers + '+ speakers)';
      levelBadgeCls = 'q-badge--success';
      panelCls = 'q-evidence q-evidence--strong';
    } else if (anyVerified) {
      levelLabel = 'Peer-checked results';
      levelBadgeCls = 'q-badge--success';
      panelCls = 'q-evidence q-evidence--strong';
    }

    const items = datasets.map(d => {
      const bits = [];
      if (d.role) bits.push(d.role === 'eval_only' ? 'eval' : d.role === 'train_dev' ? 'dev/train' : d.role);
      if (d.coverage && d.coverage.nSpeakers) bits.push(d.coverage.nSpeakers + ' speaker' + (d.coverage.nSpeakers === 1 ? '' : 's'));
      if (d.coverage && d.coverage.nItems) bits.push(d.coverage.nItems + ' items');
      if (d.coverage && d.coverage.durationS) bits.push(Math.round(d.coverage.durationS) + 's');
      if (d.coverage && d.coverage.speakerDisjoint) bits.push('speaker-disjoint');
      if (d.governance && d.governance.access) bits.push(d.governance.access === 'public' ? 'public' : 'restricted');
      return el('li', { className: 'q-evidence-item' }, [
        el('span', {}, [el('strong', { text: d.title || d.dataset })]),
        el('span', { className: 'q-evidence-meta', text: bits.join(' · ') }),
      ]);
    });

    const caveatNote = isPilot
      ? 'Numbers below show mechanism signal on small public clips, not clinical statistical power. Expanding to a larger speaker-disjoint cohort (e.g. 20–50+ speakers with speaker-clustered 95% bootstrap CIs) is needed before generalizing.'
      : (!anyVerified && b)
        ? 'Scores are self-checked by the proposer so far and have not yet been independently reproduced by another collaborator.'
        : null;

    return el('section', { id: 'section-evidence', className: panelCls }, [
      el('div', { className: 'q-evidence-head' }, [
        el('p', { className: 'q-evidence-title', text: 'Who we’ve tested on & evidence strength' }),
        el('span', { className: 'q-badge ' + levelBadgeCls, text: levelLabel }),
      ]),
      items.length ? el('ul', { className: 'q-evidence-list' }, items) : null,
      caveatNote ? el('p', { className: 'q-sub', style: 'margin-top: var(--s-3); margin-bottom: 0;', text: caveatNote }) : null,
    ]);
  }

  function renderNeedsSection(snap) {
    const questions = (snap.marks || []).filter(m => m.mark === 'question');
    if (!questions.length) return null;
    return el('section', { id: 'section-needs', className: 'q-needs' }, [
      el('p', { className: 'q-intro-label', text: 'What we need next · open questions & data gaps' }),
      el('div', { className: 'q-list' }, questions.map(q => el('div', {}, [
        markdownBlock(q.text),
        sourcesList(q.sources),
      ]))),
    ]);
  }

  function renderSummaryStrip(snap) {
    const objRows = computeObjectiveRows(snap);
    const guardRows = computeGuardRows(snap);
    const b = snap.benchmark;
    const frontier = b ? ((b.frontier && b.frontier.length) ? b.frontier : (b.selfFrontier || [])) : [];
    const attempts = snap.attempts || [];
    const marks = snap.marks || [];
    const findingsCount = marks.filter(m => m.mark === 'finding').length;
    const deadEndIds = new Set([...marks.filter(m => m.mark === 'failed-attempt').map(m => m.id), ...attempts.filter(a => a.kind === 'failed-attempt').map(a => a.id)]);
    const stats = [];

    if (objRows.length > 1) {
      const improved = objRows.filter(r => r.improved).length;
      const withGoal = objRows.filter(r => r.goal !== undefined);
      const met = withGoal.filter(r => r.goalMet).length;
      stats.push(el('div', { className: 'q-stat' }, [
        el('p', { className: 'q-stat-label', text: 'Objectives improved' }),
        el('p', { className: 'q-stat-value', text: improved + ' / ' + objRows.length }),
        el('p', { className: 'q-stat-note', text: withGoal.length ? met + ' of ' + withGoal.length + ' goals met' : 'Pareto objectives' }),
      ]));
    } else if (objRows.length === 1) {
      const r = objRows[0];
      stats.push(el('div', { className: 'q-stat' }, [
        el('p', { className: 'q-stat-label', text: 'Current best' }),
        el('p', { className: 'q-stat-value', text: r.current !== undefined ? formatScore(r.current) : '—' }),
        el('p', { className: 'q-stat-note', text: r.baseline !== undefined ? 'from ' + formatScore(r.baseline) + (r.goal !== undefined ? ' toward ' + formatScore(r.goal) : '') : r.spec.label }),
      ]));
    }

    if (guardRows.length > 0) {
      const passing = guardRows.filter(g => g.passing === true).length;
      stats.push(el('div', { className: 'q-stat' }, [
        el('p', { className: 'q-stat-label', text: 'Safety guards' }),
        el('p', { className: 'q-stat-value', text: passing + ' / ' + guardRows.length + ' pass' }),
        el('p', { className: 'q-stat-note', text: passing === guardRows.length ? 'No regressions on frontier' : 'Needs attention' }),
      ]));
    }

    if (attempts.length > 0) {
      stats.push(el('div', { className: 'q-stat' }, [
        el('p', { className: 'q-stat-label', text: 'Experiments run' }),
        el('p', { className: 'q-stat-value', text: String(attempts.length) }),
        el('p', { className: 'q-stat-note', text: frontier.length ? frontier.length + ' on Pareto frontier' : (b && b.selfChecked ? 'Self-checked runs' : 'Scored runs') }),
      ]));
    }

    if (marks.length > 0 || deadEndIds.size > 0) {
      const bits = [];
      if (findingsCount) bits.push(findingsCount + ' finding' + (findingsCount === 1 ? '' : 's'));
      if (deadEndIds.size) bits.push(deadEndIds.size + ' dead end' + (deadEndIds.size === 1 ? '' : 's'));
      stats.push(el('div', { className: 'q-stat' }, [
        el('p', { className: 'q-stat-label', text: 'What we’ve learned' }),
        el('p', { className: 'q-stat-value', text: String(marks.length) }),
        el('p', { className: 'q-stat-note', text: bits.join(' · ') || 'Notes & prior art' }),
      ]));
    }

    const navLinks = [];
    if ((snap.datasets && snap.datasets.length) || b) navLinks.push(el('a', { href: '#section-evidence', text: 'Who we tested on' }));
    if ((snap.marks || []).some(m => m.mark === 'question')) navLinks.push(el('a', { href: '#section-needs', text: 'What we need next' }));
    if (b || (snap.candidates && snap.candidates.length)) navLinks.push(el('a', { href: '#section-benchmark', text: 'Objectives & chart' }));
    if (marks.length) navLinks.push(el('a', { href: '#section-learnings', text: 'What we’ve learned (' + marks.length + ')' }));
    if (attempts.length) navLinks.push(el('a', { href: '#section-experiments', text: 'Experiments (' + attempts.length + ')' }));
    if (snap.datasets && snap.datasets.length) navLinks.push(el('a', { href: '#section-datasets', text: 'Datasets (' + snap.datasets.length + ')' }));
    if (snap.priorArt || (snap.sources && snap.sources.length)) navLinks.push(el('a', { href: '#section-prior-art', text: 'Prior art' }));

    if (!stats.length && !navLinks.length) return null;
    return el('div', {}, [
      stats.length ? el('div', { className: 'q-score-banner' }, stats) : null,
      navLinks.length > 1 ? el('nav', { className: 'q-jump-nav', 'aria-label': 'Jump to section' }, navLinks) : null,
    ]);
  }

  function renderBenchmarkSection(snap) {
    const b = snap.benchmark;
    if (!b) {
      if (!snap.candidates.length) return null;
      return el('section', { id: 'section-benchmark', className: 'q-section' }, [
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

    const objRows = computeObjectiveRows(snap);
    const guardRows = computeGuardRows(snap);
    const bestByAxis = {};
    for (const r of objRows) {
      if (r.current !== undefined) bestByAxis[r.spec.name] = r.current;
    }

    const children = [
      el('div', { className: 'q-section-head' }, [
        el('h2', { text: 'How we’re measuring it · ' + b.title }),
        b.selfChecked ? el('span', { className: 'q-badge q-badge--waiting', text: 'Self-checked benchmark' }) : el('span', { className: 'q-badge q-badge--accent', text: b.scenario }),
      ]),
    ];

    if (b.metrics && b.metrics.length) {
      const frontier = (b.frontier && b.frontier.length) ? b.frontier : (b.selfFrontier || []);
      const isSelfFrontier = !(b.frontier && b.frontier.length);

      const objectiveTrs = objRows.map(r => {
        const m = r.spec;
        const deltaText = r.delta !== undefined ? formatSignedDelta(r.delta) : '';
        const bestCls = r.current === undefined ? '' : r.improved ? (r.verified ? 'q-table-best q-table-best--good' : 'q-table-best q-table-best--self') : 'q-table-best';
        const progressEl = r.progress !== undefined
          ? el('div', { className: 'q-progress' }, [
            el('div', { className: 'q-progress-bar' + (r.verified ? '' : ' q-progress-bar--self'), style: 'width:' + Math.round(r.progress * 100) + '%' }),
          ])
          : null;
        return el('tr', {}, [
          el('td', {}, [
            el('strong', { text: m.label }),
            r.goalMet ? el('span', { className: 'q-goal-hit' + (r.verified ? '' : ' q-goal-hit--self'), text: '✓ goal met' }) : null,
            el('span', { className: 'q-table-sub', text: m.better === 'lower' ? 'Lower is better' : 'Higher is better' }),
            progressEl,
          ]),
          el('td', { className: 'num', text: r.baseline !== undefined ? formatScore(r.baseline) : '—' }),
          el('td', { className: 'num' }, [
            el('span', { className: bestCls, text: r.current !== undefined ? formatScore(r.current) : '—' }),
            deltaText ? el('span', { className: 'q-table-delta ' + bestCls, text: deltaText }) : null,
          ]),
          el('td', { className: 'num', text: r.goal !== undefined ? (m.better === 'lower' ? '≤ ' : '≥ ') + formatScore(r.goal) : '—' }),
        ]);
      });

      children.push(el('div', { className: 'q-table-wrap' }, [
        el('table', { className: 'q-table' }, [
          el('thead', {}, [el('tr', {}, [
            el('th', { text: objRows.length > 1 ? 'Objectives (Pareto)' : 'Objective' }),
            el('th', { className: 'num', text: 'Baseline' }),
            el('th', { className: 'num', text: 'Current best' }),
            el('th', { className: 'num', text: 'Goal' }),
          ])]),
          el('tbody', {}, objectiveTrs),
        ]),
      ]));

      if (guardRows.length) {
        const guardTrs = guardRows.map(g => {
          const m = g.spec;
          const statusCls = g.passing === true ? 'q-table-best q-table-best--good' : g.passing === false ? 'q-table-best q-table-best--bad' : '';
          const statusSuffix = g.passing === true ? ' ✓' : g.passing === false ? ' ✕' : '';
          return el('tr', {}, [
            el('td', {}, [
              el('strong', { text: m.label }),
              el('span', { className: 'q-table-sub', text: g.totalRuns > 0 ? g.passedRuns + '/' + g.totalRuns + ' runs pass' : 'Every run must pass' }),
            ]),
            el('td', { className: 'num', text: formatScore(g.baseline) }),
            el('td', { className: 'num' }, [
              el('span', { className: statusCls, text: g.current !== undefined ? formatScore(g.current) + statusSuffix : '—' }),
            ]),
            el('td', { className: 'num', text: (m.better === 'lower' ? '≤ ' : '≥ ') + formatScore(g.limit) }),
          ]);
        });
        children.push(el('div', { className: 'q-table-wrap' }, [
          el('table', { className: 'q-table' }, [
            el('thead', {}, [el('tr', {}, [
              el('th', { text: 'Guards (every run must pass)' }),
              el('th', { className: 'num', text: 'Baseline' }),
              el('th', { className: 'num', text: 'Latest' }),
              el('th', { className: 'num', text: 'Limit' }),
            ])]),
            el('tbody', {}, guardTrs),
          ]),
        ]));
      }

      const chartCard = renderChartCard(snap);
      if (chartCard) children.push(chartCard);

      if (frontier.length) {
        children.push(el('p', { className: 'q-chart-title', text: 'Best trade-offs (' + (isSelfFrontier ? 'self-checked frontier · ' : 'Pareto frontier · ') + frontier.length + ')' }));
        children.push(el('div', { className: 'q-list' }, frontier.map(pt => el('div', { className: 'q-card' }, [
          el('div', { className: 'q-card-head' }, [
            el('span', { className: 'q-badge ' + (isSelfFrontier ? 'q-badge--waiting' : 'q-badge--success'), text: isSelfFrontier ? 'Self-checked frontier' : (pt.replicated ? 'Replicated frontier' : 'Checked frontier') }),
            el('span', { text: '@' + pt.handle }),
          ]),
          pt.method ? el('p', { className: 'q-card-method', text: pt.method }) : null,
          buildMetricPills(b.metrics, pt.scores, pt.score, bestByAxis, pt.noteId, null, isSelfFrontier),
        ]))));
      }
    } else {
      const chartCard = renderChartCard(snap);
      if (chartCard) children.push(chartCard);
    }

    if (snap.guards && snap.guards.length) {
      const guardTrs = snap.guards.map(g => el('tr', {}, [
        el('td', {}, [el('strong', { text: g.title || g.scenario }), el('span', { className: 'q-table-sub', text: g.scenario })]),
        el('td', { className: 'num', text: g.best !== undefined ? formatScore(g.best) + ' (checked)' : g.selfBest !== undefined ? formatScore(g.selfBest) + ' (self-checked)' : '—' }),
      ]));
      children.push(el('div', { className: 'q-table-wrap' }, [
        el('table', { className: 'q-table' }, [
          el('thead', {}, [el('tr', {}, [el('th', { text: 'Guard benchmark (must not regress)' }), el('th', { className: 'num', text: 'Score' })])]),
          el('tbody', {}, guardTrs),
        ]),
      ]));
    }

    if (b.howToScore) {
      children.push(el('details', { className: 'q-details' }, [
        el('summary', { text: 'How this benchmark is scored' }),
        el('p', { text: b.howToScore }),
      ]));
    }

    return el('section', { id: 'section-benchmark', className: 'q-section' }, children);
  }

  function renderAttemptsSection(snap) {
    if (!snap.attempts || !snap.attempts.length) return null;
    const b = snap.benchmark;
    const objRows = computeObjectiveRows(snap);
    const bestByAxis = {};
    for (const r of objRows) {
      if (r.current !== undefined) bestByAxis[r.spec.name] = r.current;
    }
    const frontierIds = new Set((b && b.frontier ? b.frontier : []).map(p => p.noteId).filter(Boolean));
    const selfFrontierIds = new Set((b && b.selfFrontier ? b.selfFrontier : []).map(p => p.noteId).filter(Boolean));
    const isSelfOnly = !(b && b.frontier && b.frontier.length);

    const cards = snap.attempts.map(a => {
      if (a.kind === 'failed-attempt') {
        return el('div', { className: 'q-card' }, [
          el('div', { className: 'q-card-head' }, [
            el('span', { className: 'q-badge q-badge--danger', text: 'Dead end' }),
            el('span', { text: '@' + a.handle }),
            el('span', { text: isoDay(a.at) }),
          ]),
          a.text ? markdownBlock(a.text) : null,
          sourcesList(a.sources),
        ]);
      }

      const onVerifiedFrontier = a.onFrontier || (a.id && frontierIds.has(a.id));
      const onSelfFrontier = !onVerifiedFrontier && (a.id && selfFrontierIds.has(a.id));
      const statusBadgeClass = a.status === 'checked' ? 'q-badge--success' : a.status === 'disputed' ? 'q-badge--danger' : 'q-badge--waiting';
      const hasMulti = !!(a.scores && b && b.metrics && b.metrics.length);

      return el('div', { className: 'q-card' }, [
        el('div', { className: 'q-card-head' }, [
          !hasMulti ? el('span', { className: 'q-card-score', text: formatScore(a.score) }) : null,
          onVerifiedFrontier ? el('span', { className: 'q-badge q-badge--success', text: 'Frontier' }) : null,
          onSelfFrontier ? el('span', { className: 'q-badge q-badge--waiting', text: 'Self-frontier' }) : null,
          !onVerifiedFrontier && !onSelfFrontier ? el('span', { className: 'q-badge ' + statusBadgeClass, text: a.status || 'waiting' }) : null,
          a.movedBest && !onVerifiedFrontier ? el('span', { className: 'q-badge q-badge--accent', text: 'Moved best' }) : null,
          a.guardsPassed === false ? el('span', { className: 'q-badge q-badge--danger', text: 'Guard failed' + (a.failedGuards && a.failedGuards.length ? ': ' + a.failedGuards.join(', ') : '') }) : null,
          el('span', { text: '@' + a.handle }),
          el('span', { text: isoDay(a.at) }),
        ]),
        hasMulti ? buildMetricPills(b.metrics, a.scores, a.score, bestByAxis, a.id, a.failedGuards, isSelfOnly) : null,
        a.text ? markdownBlock(a.text) : el('p', { className: 'q-sub', text: 'Score recorded on the scoreboard; prose note kept private to group members.' }),
        sourcesList(a.sources),
      ]);
    });

    const frontierCount = snap.attempts.filter(a => a.kind === 'result' && (a.onFrontier || (a.id && (frontierIds.has(a.id) || selfFrontierIds.has(a.id))))).length;
    const badgeText = snap.attempts.length + ' logged' + (frontierCount > 0 ? ' · ' + frontierCount + ' on frontier' : '');

    return el('section', { id: 'section-experiments', className: 'q-section' }, [
      el('div', { className: 'q-section-head' }, [
        el('h2', { text: 'Experiments run' }),
        el('span', { className: 'q-badge', text: badgeText }),
      ]),
      el('div', { className: 'q-list' }, cards),
    ]);
  }

  function renderMarksSection(snap) {
    const marks = snap.marks || [];
    if (!marks.length) return null;

    const counts = {
      all: marks.length,
      finding: marks.filter(m => m.mark === 'finding').length,
      'failed-attempt': marks.filter(m => m.mark === 'failed-attempt').length,
      open: marks.filter(m => m.mark === 'direction' || m.mark === 'question').length,
      'prior-art': marks.filter(m => m.mark === 'prior-art').length,
    };

    const filterDefs = [
      ['all', 'All (' + counts.all + ')'],
      counts.finding ? ['finding', 'Findings (' + counts.finding + ')'] : null,
      counts['failed-attempt'] ? ['failed-attempt', 'Dead ends (' + counts['failed-attempt'] + ')'] : null,
      counts.open ? ['open', 'Directions & questions (' + counts.open + ')'] : null,
      counts['prior-art'] ? ['prior-art', 'Prior art (' + counts['prior-art'] + ')'] : null,
    ].filter(Boolean);

    if (!filterDefs.some(([id]) => id === currentFilter)) currentFilter = 'all';

    const matches = m => {
      if (currentFilter === 'all') return true;
      if (currentFilter === 'open') return m.mark === 'direction' || m.mark === 'question';
      return m.mark === currentFilter;
    };

    const filtered = marks.filter(matches);
    const list = el('div', { className: 'q-list' }, filtered.length ? filtered.map(m => el('div', { className: 'q-card' }, [
      el('div', { className: 'q-card-head' }, [
        el('span', { className: 'q-badge ' + (m.mark === 'failed-attempt' ? 'q-badge--danger' : m.mark === 'finding' ? 'q-badge--success' : m.mark === 'direction' ? 'q-badge--accent' : ''), text: MARK_LABELS[m.mark] || m.mark }),
        el('span', { text: '@' + m.handle }),
        el('span', { text: isoDay(m.at) }),
      ]),
      markdownBlock(m.text),
      sourcesList(m.sources),
    ])) : [el('p', { className: 'q-sub', text: 'No notes in this filter.' })]);

    const filters = filterDefs.length > 2 ? el('div', { className: 'q-filters' }, filterDefs.map(([id, label]) => {
      const btn = el('button', { type: 'button', className: 'q-filter', 'aria-pressed': String(currentFilter === id), text: label });
      btn.addEventListener('click', () => { currentFilter = id; renderQuest(); });
      return btn;
    })) : null;

    return el('section', { id: 'section-learnings', className: 'q-section' }, [
      el('div', { className: 'q-section-head' }, [
        el('h2', { text: 'What we’ve learned' }),
        el('span', { className: 'q-badge', text: marks.length + ' note' + (marks.length === 1 ? '' : 's') }),
      ]),
      filters,
      list,
    ]);
  }

  function renderDatasetsSection(snap) {
    if (!snap.datasets || !snap.datasets.length) return null;
    return el('section', { id: 'section-datasets', className: 'q-section' }, [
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
    return el('section', { id: 'section-prior-art', className: 'q-section' }, [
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

    const summaryStrip = renderSummaryStrip(snap);
    if (summaryStrip) children.push(summaryStrip);

    // Order for first-time collaborators: Evidence & sample power → What we need next → Objectives & chart → What we've learned → Experiments run → Datasets → Prior art.
    const sections = [
      renderEvidencePanel(snap),
      renderNeedsSection(snap),
      renderBenchmarkSection(snap),
      renderMarksSection(snap),
      renderAttemptsSection(snap),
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
