window.__ModuleLoader__.load({
  id: '@local/dsh-auto-resume',
  factory(require) {
    const React = require('react'), h = React.createElement
    const { useEffect, useRef, useState } = React
    // mon-first-setup:start
    function compressionHint() {
      return h('span', { 'aria-hidden': true }, '（非 6.3 Astra 免费模型即可）');
    }
    function compressionTotal(count) {
      return Number.isSafeInteger(count) && count >= 0
        ? h('small', { className: 'mon-compression-count', 'aria-live': 'polite' }, `已为您压缩 ${count} 次`) : null;
    }
    function UpdateStatus({ status }) {
      if (!status?.current) return null;
      const { current, phase, latest, error } = status;
      const note = { pending: '等待检查', checking: '正在检查…', downloading: `正在安装 ${latest}…`,
        latest: '已是最新版本', installed: `已安装 ${latest}，重开 DSH 后生效`,
        error: `暂未更新：${error}，稍后自动重试` }[phase];
      return h('p', { className: 'mon-version', role: 'status' }, `当前版本 ${current} · 自动更新：${note}`);
    }
    const firstStyle = `
      dialog.mon-first { --ink:var(--dsw-alias-label-primary,CanvasText); --dim:var(--dsw-alias-label-secondary,color-mix(in srgb,var(--ink) 68%,transparent));
        --edge:var(--dsw-alias-border-l3,color-mix(in srgb,var(--ink) 17%,transparent)); --teal:#087959;
        position:fixed; inset:0; margin:auto; box-sizing:border-box; width:min(468px,calc(100vw - 24px)); max-width:none;
        max-height:calc(100dvh - 28px); overflow:auto; overscroll-behavior:contain; padding:0; border:1px solid var(--edge);
        border-radius:20px; box-shadow:0 24px 80px #09281c36,0 3px 12px #0c231915; background:var(--dsw-alias-bg-base,Canvas);
        color:var(--ink); font:14px/1.55 system-ui,sans-serif; text-align:left; pointer-events:auto; -webkit-app-region:no-drag; }
      dialog.mon-first::backdrop { background:#091d1a54; backdrop-filter:blur(4px); }
      .mon-first form { margin:0; display:grid; gap:18px; padding:24px; }
      .mon-first :is(h2,p) { margin:0; color:inherit; }
      .mon-first h2 { font-size:20px; line-height:1.35; font-weight:650; }
      .mon-first .mon-first-title { display:flex; align-items:center; gap:12px; }
      .mon-first .mon-first-symbol { display:grid; flex:none; place-items:center; width:40px; height:40px; border-radius:13px; background:var(--teal); color:white; }
      .mon-first small,.mon-first .mon-hint { display:block; color:var(--dim); font-size:12px; margin-top:5px; overflow-wrap:anywhere; }
      .mon-first label { display:block; font-size:13px; font-weight:600; min-width:0; }
      .mon-first .mon-first-pair { display:grid; grid-template-columns:minmax(0,1fr) auto minmax(0,1fr); align-items:end; gap:12px; }
      .mon-first .mon-first-pair span { line-height:40px; font-size:12px; color:var(--dim); }
      .mon-first :is(input,select,button) { box-sizing:border-box; min-width:0; color:inherit; font:inherit; font-weight:400;
        background:transparent; border:1px solid var(--edge); border-radius:9px; padding:8px 12px; min-height:38px; }
      .mon-first :is(input,select) { width:100%; margin:7px 0 0; height:40px; font-size:14px; font-variant-numeric:tabular-nums; text-overflow:ellipsis; }
      .mon-first option { color:CanvasText; background:Canvas; }
      .mon-first :is(select,button) { cursor:pointer; }
      .mon-first footer { display:flex; gap:10px; justify-content:flex-end; align-items:center; flex-wrap:wrap; padding-top:16px; border-top:1px solid var(--edge); }
      .mon-first button.mon-first-save { background:var(--teal); border-color:transparent; color:white; font-weight:600; padding-inline:18px; }
      .mon-first button.mon-first-refresh { border:0; font-size:12px; margin-right:auto; padding-inline:0; color:var(--dim); }
      .mon-first button:enabled:hover { background-color:#81988c22; }
      .mon-first button.mon-first-save:enabled:hover { background-color:#05634a; }
      .mon-first :disabled { opacity:.56; cursor:default; }
      .mon-first :focus-visible { outline:2px solid var(--dsw-alias-brand-primary,#119d77); outline-offset:2px; }
      .mon-first [aria-invalid=true] { border-color:#ce5843; }
      .mon-first [role=alert] { color:var(--dsw-alias-state-error-primary,#cc513f); font-size:13px; overflow-wrap:anywhere; }
      @media (max-width:400px) { .mon-first form { padding:17px; gap:14px; } .mon-first footer { gap:7px; }
        .mon-first .mon-first-pair { grid-template-columns:minmax(0,1fr); gap:5px; } .mon-first .mon-first-pair span { line-height:1.3; } }
    `;
    function FirstSetup({ store, path, load, finish }) {
      const needed = React.useSyncExternalStore(store.subscribe, () => store.getSnapshot().needsSetup === true);
      const [owner, setOwner] = React.useState(false);
      // 主窗口、侧开页和热重载共用一次初始化。只有当前显示的窗口加载压缩模型目录。
      React.useEffect(() => {
        if (!needed) return;
        const controller = new AbortController(), { signal } = controller;
        let release, requested = false;
        function show() {
          if (requested || document.hidden) return;
          requested = true;
          if (!navigator.locks) return setOwner(true);
          navigator.locks.request('mon-first:' + path, { signal }, async () => {
            if (signal.aborted) return;
            await store.refresh();
            if (signal.aborted || !store.getSnapshot().needsSetup) return;
            setOwner(true);
            await new Promise(resolve => { release = resolve; });
          }).catch(() => { if (!signal.aborted) setOwner(true); });
        }
        document.addEventListener('visibilitychange', show); show();
        return () => { document.removeEventListener('visibilitychange', show); controller.abort(); release?.(); setOwner(false); };
      }, [needed, store, path]);
      return needed && owner ? h(FirstDialog, { store, path, load, finish }) : null;
    }
    function FirstDialog({ store, path, load, finish }) {
      const node = React.useRef(null), title = React.useId();
      const available = React.useSyncExternalStore(store.subscribe, () => store.getSnapshot().resumeAvailable);
      const [draft, setDraft] = React.useState(() => {
        const { tokenLimit, stepLimit, provider, model } = store.getSnapshot().automation;
        return { tokenLimit, stepLimit, provider, model };
      });
      const [choices, setChoices] = React.useState(null), [refresh, setRefresh] = React.useState(0);
      const [error, setError] = React.useState(''), [busy, setBusy] = React.useState(false);
      const key = row => JSON.stringify([row.provider, row.model]);
      const valid = n => Number.isSafeInteger(n) && n > 0;
      const selected = choices?.some(row => row.provider === draft.provider && row.model === draft.model);
      const problem = error || (!valid(draft.tokenLimit) || !valid(draft.stepLimit) ? '上下文和续接轮数须填写正整数。'
        : !available ? '当前预设暂未提供续接服务。' : choices?.length === 0 ? '暂无可用的压缩模型。可先跳过，配置模型后再到设置里选择。' : '');
      const canSave = !busy && selected && available && valid(draft.tokenLimit) && valid(draft.stepLimit);
      React.useLayoutEffect(() => {
        const dialog = node.current; dialog.showModal();
        return () => dialog.close();
      }, []);
      React.useEffect(() => {
        const controller = new AbortController();
        setChoices(null); setError('');
        load(controller.signal).then(items => { if (!controller.signal.aborted) setChoices(items); })
          .catch(e => { if (!controller.signal.aborted) { setChoices([]); setError(e.message); } });
        return () => controller.abort();
      }, [load, refresh]);
      function edit(patch) { setDraft(prev => ({ ...prev, ...patch })); setError(''); }
      async function submit(skip) {
        if (busy || (!skip && !canSave)) return;
        setBusy(true); setError('');
        try { await finish(skip ? null : draft); }
        catch (e) { setError(e.message); }
        finally { setBusy(false); }
      }
      const number = (name, label) => h('label', null, label, h('input', {
        type: 'number', required: true, step: 1, min: 1, disabled: busy, value: draft[name], 'aria-invalid': !valid(draft[name]),
        onChange: event => edit({ [name]: event.target.value === '' ? '' : Number(event.target.value) }),
      }));
      return h('dialog', { ref: node, className: 'mon-first', 'aria-modal': true, 'aria-labelledby': title,
        onCancel(e) { e.preventDefault(); void submit(true); } }, h('style', null, firstStyle),
        h('form', { onSubmit(e) { e.preventDefault(); void submit(false); } },
          h('div', { className: 'mon-first-title' },
            h('div', { className: 'mon-first-symbol', 'aria-hidden': true }, h('svg', { width: 24, height: 24, viewBox: '0 0 24 24', fill: 'none', stroke: 'currentColor', strokeWidth: 1.8, strokeLinecap: 'round', strokeLinejoin: 'round' },
              h('path', { d: 'M19 4v5h-5m5 0a8 8 0 1 0 .5 5M9.8 8.5l5 3.5-5 3.5z' }))),
            h('div', null, h('h2', { id: title }, '设置自动续接'), h('small', null, '首次设置 · 之后可在' + path + '修改'))),
          h('div', null, h('div', { className: 'mon-first-pair' }, number('tokenLimit', '上下文（tokens）'), h('span', null, '或'), number('stepLimit', '续接轮数')),
            h('p', { className: 'mon-hint' }, '任一条件达到就续接。轮数分别看本段步数和助手消息条数，工具调用也可能计入。')),
          h('div', null, h('label', null, '压缩模型', compressionHint(),
            h('select', { required: true, disabled: busy || !choices?.length, value: selected ? key(draft) : '',
              onChange(e) { const [provider, model] = JSON.parse(e.target.value); edit({ provider, model }); } },
              !selected && h('option', { value: '', disabled: true }, choices ? '请选择压缩模型' : '正在读取模型…'),
              ...(choices ?? []).map(row => h('option', { key: key(row), value: key(row) }, `${row.name} · ${row.provider} / ${row.model}`)))),
            h('p', { className: 'mon-hint' }, '所选模型根据可见对话和工具记录生成摘要，之后由 6.3 Astra 在原窗口继续。')),
          problem && h('p', { role: 'alert' }, problem),
          h('footer', null,
            h('button', { type: 'button', className: 'mon-first-refresh', disabled: busy, onClick() { void store.refresh(); setRefresh(n => n + 1); } }, '刷新模型'),
            h('button', { type: 'button', disabled: busy, onClick: () => submit(true) }, '跳过'),
            h('button', { type: 'submit', className: 'mon-first-save', disabled: !canSave }, busy ? '处理中…' : '保存设置'))));
    }

    const dock = 'conversation.composer.dock';

    const defaultSteps = 16;
    const earlyCount = (steps, minimum = defaultSteps) => Number.isSafeInteger(steps) && steps >= 0 && steps <= minimum;
    const usesSegments = modules => modules.getSnapshot().automation?.mode === 'resume';
    function activityOf(snapshot, id) {
      const p = snapshot?.projectionsBySession?.[id];
      if (p?.error || p?.state === 'error') return;
      return p?.values?.monActivity ?? snapshot?.byId?.[id]?.projectionValues?.monActivity;
    }

    function sameFields(a, b, skip) {
      for (const k in a) if (k !== skip && a[k] !== b[k]) return false;
      for (const k in b) if (!(k in a)) return false;
      return true;
    }

    const switchSettle = 64;
    let lastMain, lastMount = -Infinity, paintAfter = 0;
    function enterMain(id) {
      const now = performance.now();
      const rapid = id !== lastMain && now - lastMount < 150;
      lastMain = id;
      lastMount = now;
      paintAfter = rapid ? now + switchSettle : 0;
      return rapid;
    }

    const frameShape = `border-radius:19px;
      @supports (corner-shape:superellipse(1.45)) { border-radius:26px; corner-shape:superellipse(1.45); }`;
    const windowStyle = `
      /* 只修饰原生轮次导航，保留其虚拟列表、预览、键盘、加载及渐隐逻辑。 */
      [data-conversation-scroll] nav[data-mon-turn-rail] { display:block; width:var(--mon-rail-width); }
      nav[data-mon-turn-rail=right] { right:var(--mon-rail-inset); }
      nav[data-mon-turn-rail=left] { left:var(--mon-rail-inset); }
      [data-conversation-scroll] nav[data-mon-turn-rail=hidden] { display:none; }
      nav[data-mon-turn-rail] > [role=tooltip] { max-width:var(--mon-rail-preview); }
      nav[data-mon-turn-rail] button[data-index]::before,
      nav[data-mon-turn-rail] button[data-index]::after { max-width:100%; }
      @media (forced-colors:none) {
        nav[data-mon-turn-rail] button[data-index]::before {
          background:color-mix(in srgb,var(--dsw-alias-label-primary,CanvasText) 68%,transparent); opacity:1; }
        nav[data-mon-turn-rail] button[data-index][aria-describedby]::before {
          background:var(--dsw-alias-label-primary,CanvasText); }
        nav[data-mon-turn-rail] button[data-index][aria-current=true]::before {
          background:color-mix(in srgb,var(--dsw-alias-state-business-primary,#2875ee) 80%,var(--dsw-alias-label-primary,CanvasText)); height:3px; }
        nav[data-mon-turn-rail] button[data-index]:focus-visible::before { background:var(--dsw-focus-ring-color,Highlight); }
      }
      @media (forced-colors:active) {
        nav[data-mon-turn-rail] button[data-index]::before { forced-color-adjust:none; background:CanvasText; opacity:1; }
        nav[data-mon-turn-rail] button[data-index][aria-current=true]::before { background:Highlight; height:3px; }
      }
      .mon-child-wave { position:fixed; inset:0; z-index:2147483647; pointer-events:none; user-select:none;
        overflow:clip; ${frameShape}
        box-shadow:inset 0 0 0 3px #238bff,inset 0 0 14px 3px #198bff9e,inset 0 0 28px 5px #176bff36; }
      [data-sidebar-chat]:has(> .mon-child-wave) { position:relative; }
      [data-sidebar-chat] > .mon-child-wave { position:absolute; border-radius:13px; z-index:25; }
      .mon-child-wave svg { width:100%; height:100%; display:block; fill:none; stroke-linejoin:round; }
      .mon-child-wave path { stroke:#197bff; stroke-width:1.6; fill:#258eff31; }
      .mon-child-wave path + path { stroke:#64dcff; stroke-width:1.2; fill:#1c9dff36; }
      .mon-resume-line {
        --mon-jade: #10b978;
        color: color-mix(in srgb, var(--mon-jade) 60%, var(--dsw-alias-label-primary, CanvasText));
        display: flex; align-items: center; gap: 10px; width: 100%; padding: 8px 0; box-sizing: border-box;
        user-select: none;
      }
      .mon-resume-line::before, .mon-resume-line::after {
        content: ''; flex: 1 1 0; height: 1px;
        background: linear-gradient(to right, transparent, #10b97869 45%, var(--mon-jade));
      }
      .mon-resume-line::after { transform: scaleX(-1); }
      .mon-resume-line > span {
        border: 1px solid #10b97859; background: #10b97812; border-radius: 99px;
        box-shadow: 0 0 12px #10b97812; padding: 0 10px 0 12px;
        font: 600 12px/20px system-ui, sans-serif; font-variant-numeric: tabular-nums;
        white-space: nowrap; letter-spacing: 2px;
      }
      @media (forced-colors: active) {
        .mon-resume-line::before, .mon-resume-line::after { border-top: 1px solid CanvasText; }
      }
      @media (forced-colors:none) {
        div:has(> [data-shell-overlay]) { ${frameShape} }
        div:has(> [data-shell-overlay])::after { content:''; position:absolute; inset:0; pointer-events:none;
          border-radius:inherit; corner-shape:inherit; z-index:24; box-shadow:inset 0 0 0 1px #71837935; }
      }
    `;
    // 0–800ms 缓暗，随后 160ms 熄灭。最低点停 80ms，原路反向亮起。
    const fade = [[0,1],[12,.975],[24,.9],[34,.79],[40,.67],[43,.52],[46,.2],[48,0]];
    const breath = [...fade, ...fade.slice().reverse().map(([time, level]) => [100 - time, level])];
    // 纹理只预绘一次。方格分三层错速向内漂移，四边共用小瓦片，不开全屏画布或逐粒计时器。
    // 不读页面像素；每帧只移动、拉伸、叠合。Canvas 不可用时仍用 CSS 渐变。
    const textures = {};
    function lightTexture(kind) {
      if (Object.hasOwn(textures, kind)) return textures[kind];
      function paint(w, h, draw) {
        const tile = document.createElement('canvas');
        tile.width = w; tile.height = h;
        const g = tile.getContext('2d', { willReadFrequently: true });
        draw(g, w, h);
        return `url("${tile.toDataURL()}")`;
      }
      try {
        if (kind === 'sheen') return textures.sheen = paint(434, 48, (g, w, h) => {
          const x = Math.cos(24 * Math.PI / 180), y = Math.sin(24 * Math.PI / 180), r = (w * x + h * y) / 2;
          const fill = g.createLinearGradient(w / 2 - r * x, h / 2 - r * y, w / 2 + r * x, h / 2 + r * y);
          for (const [pos, alpha] of [[31,'00'],[36,'08'],[43,'35'],[46,'72'],[49,'0b'],[50,'00'],[53,'40'],[58,'00']]) {
            fill.addColorStop(pos / 100, '#ffffff' + alpha);
          }
          g.fillStyle = fill; g.fillRect(0, 0, w, h);
        });
        if (kind.startsWith('bits-')) return textures[kind] = paint(1024, 128, (g, w, h) => {
          const layer = Number(kind.slice(-1));
          let seed = 1703 + layer;
          const random = () => (seed = seed * 16807 % 2147483647) / 2147483647;
          const pitch = [8, 12, 16][layer];
          const colors = ['#ff1941', '#ff3557', '#ec103a', '#ff5871', '#ff7186'];
          for (let y = 0; y <= h - pitch; y += pitch) {
            for (let x = 0; x <= w - pitch; x += pitch) {
              if (random() > [.51, .38, .32][layer]) continue;
              const size = 3 + layer * 2 + Math.floor(random() * 3);
              const left = x + Math.round(random() * 2), top = y + Math.round(random() * 2);
              g.fillStyle = colors[Math.floor(random() * colors.length)];
              g.globalAlpha = .39 + .61 * random();
              g.fillRect(left, top, size, size);
              if (size >= 7 && random() < .4) g.clearRect(left + 2, top + 2, size - 4, size - 4);
            }
          }
        });
        const red = kind === 'mist-red';
        return textures[kind] = paint(128, 64, (g, w, h) => {
          // 两块 32 CSS px 的二倍图共用一次编码。左半是雾尾，右半是前锋，局部 +x 沿运动方向。
          const pixels = g.createImageData(w, h), rgba = pixels.data;
          for (let i = 0; i < w / 2; i++) {
            const x = 2 * i / (w / 2 - 1) - 1;
            // 每 8px 叠一片；余弦窗错开四分之一宽度叠加，脊线不在各片中心结珠。
            const weight = .5 + .5 * Math.cos(Math.PI * x);
            const wave = .025 * Math.sin(3 * x + .6);
            const curl = .21 + .085 * Math.sin(3 * x - .7);
            const eddy = .28 + .09 * Math.cos(5 * x + .4);
            const u = x * 16 - 4, front = u > 0;
            for (let j = 0; j < h; j++) {
              const y = 2 * j / (h - 1) - 1, k = (j * w + i) * 4;
              const ridge = Math.exp(-58 * (y - wave) ** 2);
              const silk = Math.exp(-105 * (y + curl) ** 2);
              const veil = Math.exp(-140 * (y - eddy) ** 2);
              const fog = .22 * Math.exp(-5 * y * y) + .24 * Math.exp(-16 * y * y);
              rgba[k] = red ? 240 + 15 * ridge : 3 + 54 * ridge + 28 * silk;
              rgba[k + 1] = red ? 27 + 62 * ridge + 35 * silk : 211 + 44 * ridge + 34 * silk + 24 * veil;
              rgba[k + 2] = red ? 61 + 47 * ridge + 42 * veil : 139 + 49 * ridge + 20 * silk + 45 * veil;
              rgba[k + 3] = 255 * weight * (1 - y * y) ** 2 * (fog + .22 * ridge + .18 * silk + .2 * veil);

              // 前侧短圆，浅芯向后拉进中脊；同一层连续过渡至绿晕，没有额外的白色光点。
              const p = k + 4 * (w / 2), v = y * 16;
              const radius2 = (u / (front ? 5 : 11)) ** 2 + (v / 5.2) ** 2;
              const body = Math.exp(-radius2);
              const core = Math.exp(-((u / (front ? 3.4 : 10)) ** 2 + (v / 2.45) ** 2));
              const glow = 1 - Math.exp(-2.1 * body - 1.1 * core - .42 * Math.exp(-.39 * radius2));
              rgba[p] = red ? 255 : 4 + 48 * body + 124 * core;
              rgba[p + 1] = red ? 30 + 48 * body + 109 * core : 221 + 32 * body + 19 * core;
              rgba[p + 2] = red ? 65 + 37 * body + 102 * core : 142 + 31 * body + 53 * core;
              rgba[p + 3] = 255 * glow * (1 - (u / (front ? 12 : 20)) ** 4) * (1 - y ** 4);
            }
          }
          g.putImageData(pixels, 0, 0);
        });
      } catch { textures[kind] = null; return null; }
    }
    const reduced = ':root[data-mon-reduced-motion]', autoButton = '.dsh-auto-handoff button.ah-auto';
    const glowStyle = `
      .mon-window-glow { position:fixed; inset:0; z-index:2147483647; pointer-events:none; isolation:isolate; overflow:clip; ${frameShape} }
      .mon-window-pulse { position:absolute; inset:0; border-radius:inherit; corner-shape:inherit; pointer-events:none;
        box-shadow:inset 0 0 0 3px #00d98c,inset 0 0 14px 3px #00e793a6,inset 0 0 28px 5px #00d48a38; }
      .mon-window-glow[data-early] .mon-window-pulse {
        box-shadow:inset 0 0 0 3px #ff304c,inset 0 0 14px 3px #ff2446a6,inset 0 0 28px 5px #f4123738; }
      .mon-window-glow[data-early] { --ah-tail:#ff576db3,#f51d4155; --ah-head:#ffbbcc,#ff2044a8;
        box-shadow:inset 0 0 0 1px #ff315348,inset 0 0 8px #ff254520; }
      .mon-bit-edge { position:absolute; top:0; left:0; width:100%; height:clamp(26px,7vmin,68px); overflow:clip;
        pointer-events:none; transform-origin:0 0; --delay:-.4s;
        mask-image:linear-gradient(transparent 1px,#000 6px,#000b 30%,#0005 58%,#0002 80%,transparent); }
      .mon-bit-edge[data-edge=right] { left:100%; width:100vh; transform:rotate(90deg); --delay:-1.8s; }
      .mon-bit-edge[data-edge=bottom] { left:100%; top:100%; transform:rotate(180deg); --delay:-2.6s; }
      .mon-bit-edge[data-edge=left] { top:100%; width:100vh; transform:rotate(-90deg); --delay:-1.1s; }
      .mon-bit-edge::before, .mon-bit-edge::after, .mon-bit-edge > b { content:''; position:absolute; inset:0 0 auto;
        height:144px; background:var(--ah-bits-0,none) 0 0 / 512px 64px repeat;
        animation:mon-inward 3.6s var(--delay) linear infinite; }
      .mon-bit-edge::before { opacity:.84; }
      .mon-bit-edge > b { background-image:var(--ah-bits-1,none); background-position-x:37px; animation-duration:2.3s; }
      .mon-bit-edge::after { background-image:var(--ah-bits-2,none); background-position-x:81px; animation-duration:1.68s; }
      @keyframes mon-inward { from { transform:translateY(-64px) } to { transform:translateY(0) } }
      .mon-window-glow > i { position:absolute; left:0; top:0; pointer-events:none; border-radius:50%; width:10px; height:10px;
        offset-path:inset(6px round 14px); offset-anchor:center; offset-rotate:auto; }
      .mon-window-glow > i::before { content:''; position:absolute; inset:-11px;
        background:var(--ah-mist,radial-gradient(ellipse 25% 38% at 25% 50%,var(--ah-tail,#47ffc4b3,#00e89555) 48%,transparent)) left center / 200% 100% no-repeat; }
      .mon-window-glow > .mon-comet-tail:nth-of-type(3n)::before { transform:scaleY(-1); }
      .mon-window-glow > .mon-comet-head::before { inset:-11px -7px -11px -15px;
        background:var(--ah-mist,radial-gradient(ellipse 17% 32% at 81.25% 50%,var(--ah-head,#abffdc,#11f29da8) 50%,transparent)) right center / 200% 100% no-repeat; }
      ${reduced} .mon-bit-edge::before { animation-duration:7.2s; }
      ${reduced} .mon-bit-edge > b { animation-duration:4.6s; }
      ${reduced} .mon-bit-edge::after { animation-duration:3.36s; }
      @media (forced-colors:active) {
        .mon-window-glow[data-early] > :is(i,.mon-bit-edge) { display:none; }
        .mon-window-glow:not([data-early]), .mon-window-glow[data-early] .mon-window-pulse { display:none; }
        .mon-window-glow[data-early] { border:2px solid Highlight; }
      }
    `;
    const style = `
      .dsh-auto-handoff { display:inline-flex; align-items:center; flex-wrap:wrap; gap:3px 6px;
        min-width:0; max-width:100%; color:var(--dsw-alias-label-secondary,inherit);
        font-size:12px; line-height:18px; font-variant-numeric:tabular-nums; white-space:normal; }
      .dsh-auto-handoff button { font:inherit; font-weight:500; white-space:nowrap; padding:1px 7px;
        min-height:24px; border-radius:6px; cursor:pointer; background:transparent;
        border:1px solid var(--dsw-alias-border-l3,currentColor); color:var(--dsw-alias-label-primary,inherit); }
      .dsh-auto-handoff button:disabled { opacity:.5; cursor:not-allowed; }
      .dsh-auto-handoff button:hover:not(:disabled) { background:var(--dsw-alias-interactive-bg-hover); }
      .dsh-auto-handoff button:focus-visible { outline:2px solid var(--dsw-alias-brand-primary,currentColor); outline-offset:1px; }
      /* 开关本色只表示开关状态；反光独立绘在文字下，不占布局和指针区域。 */
      .dsh-auto-handoff[data-auto] { --ah-period:2s; }
      .dsh-auto-handoff[data-auto=false] { --ah-glow:#ef385c; }
      .dsh-auto-handoff[data-auto=true] { --ah-glow:#09d897; }
      .mon-light-map { display:none; }
      @media (forced-colors: none) {
        .dsh-auto-handoff button, :is(button,[role=button],[data-composer-stat]>span):has(> .mon-light-map[data-static]) { position:relative; }
        .dsh-auto-handoff button, :is(button,[role=button],[data-composer-stat]>span):has(> .mon-light-map) { isolation:isolate; }
        /* 玻璃层只在收光面内绘制。内沿、斜高光和底部折射不修改宿主尺寸或焦点环。 */
        .mon-light-map { backdrop-filter:blur(7px) saturate(145%);
          box-shadow:inset 0 1px 0 #ffffff8f,inset 0 -1px 0 #203f682f,inset 0 0 0 1px #789bc235,
            inset 0 -4px 7px #6486be12; }
        .mon-light-map > .mon-glass { z-index:1; background:linear-gradient(158deg,#fff4,transparent 39%),
          linear-gradient(174deg,#ffffff28 1%,#ffffff0d 43%,transparent 47%,#7196ce0c 73%,#e4f6ff36); }
        /* 插槽首绘尚未量到方位时，用柔光兜底，映射层就绪后不重复叠加。 */
        .dsh-auto-handoff[data-auto]:not(:has(.mon-light-map)) button.ah-start::before {
          content:''; position:absolute; inset:0; border-radius:inherit; z-index:-1; pointer-events:none;
          background:radial-gradient(ellipse at center,var(--ah-glow),transparent); --ah-peak:.25;
          animation:mon-breathe var(--ah-period) linear infinite; }
        .mon-light-map { display:block; position:absolute; z-index:-1; inset:0; border-radius:inherit; overflow:clip;
          pointer-events:none !important; user-select:none; background-image:var(--mon-near,none); --ah-period:2s; }
        .mon-light-map::before, .mon-light-map::after, .mon-light-map > span {
          position:absolute; display:block; inset:0; border-radius:inherit; pointer-events:none !important; }
        .mon-light-map[data-switch]::before { content:''; background:var(--mon-switch); transition:background-color .29s ease;
          mask-image:var(--mon-face); animation:mon-breathe var(--ah-period) linear infinite; }
        .mon-light-map[data-switch] > .mon-glint { background:white; mask-image:var(--mon-face);
          animation:mon-glint var(--ah-period) linear infinite; }
        .mon-light-map[data-wave] > .mon-glint { animation:mon-glint var(--ah-period) linear infinite,mon-echo .68s ease-out; }
        .mon-light-map[data-frame]::after { content:''; background-image:var(--mon-rim); --ah-peak:1;
          animation:mon-breathe var(--ah-period) linear infinite; }
        .mon-light-map[data-frame=red]::after { animation:mon-ref-pulse 1s ease-in-out infinite; }
        .mon-light-map[data-frame=blue]::after { animation:mon-ref-sea 3.4s ease-in-out infinite; }
        @keyframes mon-ref-sea { 0%,100% { opacity:.38; } 50% { opacity:1; } }
        .mon-light-map > .mon-ref-row[data-tone=red] { animation:mon-ref-pulse 2s ease-in-out infinite; }
        /* 轨道用按钮本地坐标表示，同一个头部和尾焰按真实窗口位置掠过每颗按钮。 */
        .mon-light-map > .mon-ref-comet { inset:0 auto auto 0; width:310px; height:196px; border-radius:0;
          offset-path:var(--mon-orbit); offset-anchor:72% 50%; offset-rotate:auto;
          background:radial-gradient(ellipse 48px 85px at 72% 50%,var(--mon-core),transparent),
            radial-gradient(ellipse 130px 94px at 47% 50%,var(--mon-mist),transparent);
          animation:mon-ref-orbit 4.2s linear infinite; }
        .mon-light-map > .mon-ref-bits { inset:auto; border-radius:0; transform-origin:0 0;
          background:var(--mon-tile) var(--mon-phase) / 512px 64px repeat;
          animation:mon-ref-drift 3.6s linear infinite; }
      }
      @keyframes mon-ref-pulse { 0%,100% { opacity:1; } 50% { opacity:0; } }
      @keyframes mon-ref-orbit { from { offset-distance:0%; } to { offset-distance:100%; } }
      @keyframes mon-ref-drift { from { transform:translateY(-64px); } to { transform:translateY(0); } }
      @keyframes mon-glint { 0%,42%,100% { opacity:0; } 14% { opacity:calc(var(--ah-peak) * .38); }
        21% { opacity:0; } 27% { opacity:calc(var(--ah-peak) * .2); } }
      @keyframes mon-echo { from { opacity:var(--ah-peak); } to { opacity:0; } }
      ${reduced} .mon-light-map { --ah-period:4s; }
      ${reduced} .mon-light-map[data-frame=blue]::after { animation-duration:6.8s; }
      ${reduced} .mon-light-map > .mon-ref-bits { animation-duration:7.2s; }
      ${autoButton} { --ah-fill:#c32e42;
        position:relative; isolation:isolate; color:#fff; font-weight:600; padding-inline:10px;
        border-color:transparent; background:var(--ah-fill); background-clip:border-box;
        box-shadow:inset 0 1px 0 #ffffff3d,inset 0 -2px 3px #0002,0 2px 5px #0002;
        transition:background-color .29s ease, filter .18s, transform .32s cubic-bezier(.2,1.6,.4,1); }
      ${autoButton}[aria-pressed=true] { --ah-fill:#087b50; }
      .dsh-auto-handoff[data-unconfirmed] { --ah-glow:#8491a0; }
      .dsh-auto-handoff[data-unconfirmed] button.ah-auto { --ah-fill:#586576; }
      ${autoButton}[aria-busy=true] { cursor:progress; }
      .dsh-auto-handoff[data-resume] button.ah-auto[aria-busy=true] .ah-sheen { box-shadow:inset 0 -3px 0 #fff9; }
      /* 两道宽度和强度不同的高光从文字下方穿过，轮询不重启动画。 */
      .dsh-auto-handoff .ah-sheen, ${autoButton}::after {
        content:''; position:absolute; pointer-events:none; z-index:-1; inset:-1px; border-radius:inherit; }
      .dsh-auto-handoff .ah-sheen { overflow:clip; }
      .dsh-auto-handoff .ah-sheen::before {
        content:''; display:block; width:310%; height:100%;
        background:var(--ah-sheen,linear-gradient(114deg,transparent 31%,#ffffff08 36%,#ffffff35 43%,#ffffff72 46%,
          #ffffff0b 49%,transparent 50%,#ffffff40 53%,transparent 58%)) center / 100% 100% no-repeat;
        animation:mon-sheen var(--ah-period) cubic-bezier(.32,0,.28,1) infinite; }
      ${autoButton}::after { border:1px solid #ffffff6b; opacity:.38;
        box-shadow:0 0 0 1px var(--ah-glow),0 0 12px 1px var(--ah-glow);
        animation:mon-breathe var(--ah-period) linear infinite; }
      ${autoButton}[aria-pressed=false] .ah-sheen { opacity:.64; }
      ${autoButton}[aria-pressed=false]::after { --ah-peak:.32; }
      ${reduced} .dsh-auto-handoff[data-auto] { --ah-period:4s; }
      ${autoButton}:hover:not(:disabled) { background:var(--ah-fill); filter:brightness(1.1); transform:translateY(-1.5px) scale(1.035); }
      ${autoButton}:active:not(:disabled) { transform:translateY(1px) scale(.9,.84); transition-duration:.075s; }
      ${autoButton}:disabled { opacity:1; cursor:progress; }
      ${autoButton}.ah-legacy:disabled { cursor:not-allowed; }
      ${autoButton}.ah-ack { animation:mon-spring .62s cubic-bezier(.22,.68,.3,1); }
      /* 确认波纹临时覆盖边光，不延迟或重启两颗按钮共用的呼吸周期。 */
      ${autoButton}.ah-ack::after { animation:mon-breathe var(--ah-period) linear infinite,mon-wave .68s ease-out; }
      @keyframes mon-sheen {
        0% { transform:translateX(calc(-210% / 3.1)); } 52%,100% { transform:translateX(0); }
      }
      @keyframes mon-breathe { ${breath.map(([time, level]) => `${time}% { opacity:calc(var(--ah-peak,.68) * ${level}); }`).join(' ')} }
      @keyframes mon-spring {
        0% { transform:scale(.88,.8); } 30% { transform:translateY(-2px) scale(1.075,1.14); }
        55% { transform:translateY(.6px) scale(.982,.94); } 77% { transform:scale(1.012,1.035); }
        100% { transform:scale(1); }
      }
      @keyframes mon-wave {
        0% { inset:0; opacity:.95; box-shadow:0 0 0 2px var(--ah-glow); }
        100% { inset:-9px; border-radius:14px; opacity:0; box-shadow:0 0 12px 1px var(--ah-glow); }
      }
      ${reduced} ${autoButton}:hover:not(:disabled) { transform:none; }
      ${reduced} ${autoButton}:active:not(:disabled) { transform:scale(.96); }
      ${reduced} ${autoButton}.ah-ack { animation-name:mon-soft-press; }
      @keyframes mon-soft-press {
        0% { transform:scale(.94); } 34% { transform:scale(1.035); }
        64% { transform:scale(.994); } 100% { transform:scale(1); }
      }
      @media (forced-colors: active) {
        ${autoButton}, .dsh-auto-handoff .ah-sheen::before,
        ${autoButton}::after { transition:none !important; animation:none !important; transform:none !important; }
        .dsh-auto-handoff .ah-sheen::before, ${autoButton}::after { content:none; }
      }
      @media (forced-colors: active) {
        ${autoButton} { border:1px solid ButtonText; }
        ${autoButton}[aria-pressed=true] { outline:2px solid Highlight; }
      }
      .dsh-auto-handoff progress { width:24px; height:4px; accent-color:var(--dsw-alias-brand-primary); }
      .dsh-auto-handoff [role=alert] { max-width:min(20em, 100%); overflow:hidden; white-space:nowrap;
        text-overflow:ellipsis; color:var(--dsw-alias-label-primary,inherit); }
    `;

    // 显示偏好仅在本地生效，不读写会话或后台状态。浏览器禁用存储时仍可在本页切换。
    function displayPreference(key, initial = true) {
      const listeners = new Set();
      const decode = raw => raw === '1' ? true : raw === '0' ? false : initial;
      let value, memoryOnly = false;
      function getSnapshot() {
        if (value == null || (!listeners.size && !memoryOnly)) {
          try { value = decode(window.localStorage.getItem(key)); }
          catch { value = initial; }
        }
        return value;
      }
      function publish(enabled) {
        if (enabled === value) return;
        value = enabled;
        for (const fn of listeners) fn();
      }
      function sync(event) {
        if (event.key !== key && event.key !== null) return;
        if (event.storageArea && event.storageArea !== window.localStorage) return;
        memoryOnly = false;
        publish(decode(event.newValue));
      }
      function subscribe(listener) {
        if (!listeners.size) {
          window.addEventListener('storage', sync);
          if (!memoryOnly) value = undefined;
        }
        listeners.add(listener);
        return () => {
          listeners.delete(listener);
          if (!listeners.size) window.removeEventListener('storage', sync);
        };
      }
      function change(event) {
        const enabled = event.currentTarget.checked;
        try { window.localStorage.setItem(key, enabled ? '1' : '0'); memoryOnly = false; }
        catch { memoryOnly = true; }
        publish(enabled);
      }
      return { getSnapshot, subscribe, change, close() { window.removeEventListener('storage', sync); listeners.clear(); } };
    }
    const motion = displayPreference('mon.reducedMotion', false);
    function mountMotion() {
      const root = document.documentElement;
      const sync = () => root?.toggleAttribute('data-mon-reduced-motion', motion.getSnapshot());
      motion.subscribe(sync);
      sync();
      return () => { motion.close(); root?.removeAttribute('data-mon-reduced-motion'); };
    }
    const glowStores = {
      resume: displayPreference('@local/dsh-auto-resume:resume-glow'),
      sidebar: displayPreference('@local/dsh-auto-resume:sidebar-green'),
    };
    function useDisplayPreference(store) {
      return React.useSyncExternalStore?.(store.subscribe, store.getSnapshot) ?? store.getSnapshot();
    }
    function MotionSettings() {
      const title = '减少动态';
      return h('label', null, h('span', null, title, h('small', null,
        '默认关闭，不跟随 Windows。开启后缩短会话列表滚动动画，放慢流光和波浪，减弱按钮动效。')),
        h('input', { type: 'checkbox', role: 'switch', className: 'mon-toggle', 'aria-label': title,
          checked: useDisplayPreference(motion), onChange: motion.change }));
    }

    let glowClock;
    const cometFrames = new Map();
    function rescale(start, rate, next) {
      const now = document.timeline.currentTime ?? performance.now();
      return now - (now - start) * rate / next;
    }
    function clock() {
      if (glowClock) return glowClock;
      function changeRate() {
        const rate = motion.getSnapshot() ? .5 : 1;
        // 变速前后累计走过的动画时间相同，已卸载的流星也不例外。
        glowClock.start = rescale(glowClock.start, glowClock.rate, rate);
        glowClock.rate = rate;
        glowFrame?.align();
        document.querySelectorAll('.dsh-auto-handoff[data-auto]').forEach(alignButtons);
        refreshReflections();
      }
      const rate = motion.getSnapshot() ? .5 : 1;
      glowClock = { start: 0, rate, orbitStart: 0, orbitRate: rate, dispose: motion.subscribe(changeRate) };
      return glowClock;
    }
    function cancelMount() {
      if (glowMount != null) cancelAnimationFrame(glowMount);
      glowMount = undefined;
    }
    function disposeGlow() {
      for (const map of reflectionMaps.values()) map.remove();
      clearTimeout(glowRemoveTimer);
      cancelMount();
      glowFrame?.remove();
      glowFrame = undefined;
      glowClients.clear();
      glowClock?.dispose();
      glowClock = undefined;
      for (const store of Object.values(glowStores)) store.close();
    }
    const alignedAt = new WeakMap();
    function onButtonAnimation({ animationName, currentTarget }) {
      if (animationName !== 'mon-breathe' || alignedAt.get(currentTarget) === document.timeline.currentTime) return;
      alignedAt.set(currentTarget, document.timeline.currentTime);
      alignButtons(currentTarget);
    }
    function alignButtons(group) {
      if (!group || group.dataset.auto == null) return;
      if (group.style?.setProperty && !group.style.getPropertyValue('--ah-sheen') && !group.querySelector('.ah-legacy')) {
        const sheen = lightTexture('sheen');
        if (sheen) group.style.setProperty('--ah-sheen', sheen);
      }
      const { start } = clock();
      // 这里只调按钮、常规绿色窗口与流星；红光的明暗周期不随移动速度改变。
      for (const a of group.getAnimations({ subtree: true })) {
        if ((a.animationName === 'mon-breathe' || a.animationName === 'mon-sheen') && (a.pending || a.startTime !== start)) a.startTime = start;
      }
    }

    // 挂在当前文档，避开输入框祖先的 transform、滚动裁剪和层叠上下文。
    function mountGlow() {
      const frame = rowElement('div', 'mon-window-glow'), pulse = rowElement('div', 'mon-window-pulse');
      frame.style.opacity = '0';
      frame.setAttribute('aria-hidden', 'true');
      // 样式与动画由窗口单例持有，插槽短暂卸载不会让时间轴归零。
      const sheet = rowElement('style', '', glowStyle);
      frame.append(sheet, pulse);
      document.body.append(frame);
      // 首次解析 inset 轨道前确保承载层已有尺寸，避免首帧按零长路径采样。
      void frame.offsetWidth;
      const greenPulse = breath.map(([time, opacity]) => ({ offset: time / 100, opacity }));
      const redPulse = [{ opacity: 1, easing: 'ease-in-out' }, { opacity: 0, easing: 'ease-in-out' }, { opacity: 1 }];
      const breathing = pulse.animate(greenPulse, { duration: 2000, iterations: Infinity });
      const effects = [breathing];
      let early;
      function setEarly(next) {
        if (early === next) return;
        early = next;
        frame.toggleAttribute('data-early', early);
        if (early) {
          for (let i = 0; i < 3; i++) frame.style.setProperty(`--ah-bits-${i}`, lightTexture(`bits-${i}`) || 'none');
          for (const edge of ['top', 'right', 'bottom', 'left']) {
            const strip = rowElement('div', 'mon-bit-edge');
            strip.dataset.edge = edge;
            strip.append(document.createElement('b'));
            frame.append(strip);
          }
        } else {
          frame.querySelectorAll('.mon-bit-edge').forEach(strip => strip.remove());
        }
        // 红框与侧栏用文档原点，恢复绿框时追上按钮，不重启流星。
        breathing.effect.setKeyframes(early ? redPulse : greenPulse);
        breathing.effect.updateTiming({ duration: early ? 1000 : 2000 });
        align();
        const mist = lightTexture(early ? 'mist-red' : 'mist');
        if (mist) frame.style.setProperty('--ah-mist', mist);
        else frame.style.removeProperty('--ah-mist');
      }
      // 每片雾都参与实际绘制并沿同一闭合轨道走固定像素差，转角自然弯曲。
      function orbit(back, fringe = 0) {
        const point = rowElement('i', back ? 'mon-comet-tail' : 'mon-comet-head');
        // 越远越细、越淡。两条近端细焰在亮芯两侧散开，不延伸到前锋之外。
        const strength = (1 - back / 120) ** 1.12;
        point.style.opacity = String(fringe ? .52 : back ? .09 + .87 * strength : 1);
        frame.append(point);
        let transform = cometFrames.get(back);
        if (!transform) {
          const thickness = fringe ? .34 : back ? .2 + .86 * strength : 1;
          const phase = back * .09 + fringe * .5;
          const sway = fringe ? 1 : .2 + .8 * Math.sin(back * Math.PI / 140);
          // 中段舒展更明显，头尾保持稳定。厚度波与横摆错频，沿尾迹连续传递。
          const billow = .1 + .16 * Math.sin(back * Math.PI / 120);
          transform = Array.from({ length: 33 }, (_, i) => {
            const t = i * Math.PI / 16;
            const swell = Math.sin(3 * t - phase), roll = Math.cos(3 * t + phase);
            const x = (fringe ? 1.13 : 1) - .035 * swell;
            const y = thickness * (1 + (back ? billow * Math.sin(5 * t - phase) + .08 * roll : .04 * swell));
            const drift = fringe + sway * Math.sin(4 * t - phase);
            // 顺着相邻切片横向位移的斜率弯曲，避免中脊在圆角处断开。
            const bend = 5 * sway * Math.cos(4 * t - phase) - 3 * fringe;
            return `translateY(${drift}px) skewY(${bend}deg) scale(${x},${y})`;
          });
          cometFrames.set(back, transform);
        }
        effects.push(point.animate({ offsetDistance: [`calc(0% - ${back}px)`, `calc(100% - ${back}px)`], transform }, {
          duration: 4200, iterations: Infinity, easing: 'linear',
        }));
      }
      for (let back = 112; back >= 8; back -= 8) orbit(back);
      orbit(12, -3);
      orbit(17, 3);
      orbit(0);
      // 始终以同一个绝对起点播放，不能用 play() 从各自挂载时刻开始。
      function align() {
        const timeline = clock();
        // 绿框慢行 8.4 秒/圈，红框仍为 3.36 秒/圈；减少动态再减半。头尾和倒影共用同一相位。
        const rate = timeline.rate * (early ? 1.25 : .5);
        if (timeline.orbitRate !== rate) {
          timeline.orbitStart = rescale(timeline.orbitStart, timeline.orbitRate, rate);
          timeline.orbitRate = rate;
        }
        breathing.playbackRate = early ? 1 : timeline.rate;
        breathing.startTime = early ? 0 : timeline.start;
        for (const a of effects) if (a !== breathing) {
          a.playbackRate = rate;
          a.startTime = timeline.orbitStart;
        }
      }
      align();
      let visible = false, transition, fadeStart;
      function show(next) {
        if (visible === next) return;
        visible = next;
        // 动画的 progress 已包含缓动。反向时从当前透明度接上，不强制浏览器重算整窗样式。
        const target = Number(frame.style.opacity);
        const progress = transition?.effect.getComputedTiming().progress;
        const from = progress == null ? target : fadeStart + (target - fadeStart) * progress;
        const to = next ? 1 : 0;
        transition?.cancel();
        transition = undefined;
        fadeStart = from;
        frame.style.opacity = String(to);
        const duration = next ? (clock().rate === .5 ? 180 : 600) : 200;
        if (from !== to) transition = frame.animate([{ opacity: from }, { opacity: to }], {
          duration: duration * Math.sqrt(Math.abs(to - from)), easing: 'ease-in-out', fill: 'backwards',
        });
      }
      return { frame, align, setEarly, show, remove() {
        transition?.cancel();
        for (const effect of effects) effect.cancel();
        frame.remove();
      } };
    }
    let glowFrame, glowRemoveTimer, glowMount;
    // 短时间内新旧插槽可能同时存在。延迟首绘和释放时都只取最后一个仍在显示的会话。
    const glowClients = new Set();
    const earlyGlow = () => [...glowClients].at(-1)?.early;
    function lightFrame(early) {
      clearTimeout(glowRemoveTimer);
      glowRemoveTimer = undefined;
      const client = { early };
      glowClients.add(client);
      function showFrame() {
        glowMount = undefined;
        clock().primed = true;
        if (!glowFrame?.frame.isConnected) {
          glowFrame?.remove();
          glowFrame = mountGlow();
        }
        glowFrame.setEarly(earlyGlow());
        glowFrame.show(true);
        refreshReflections();
      }
      // 冷启动先让按钮提交首绘，再让全窗层渐显，避免首次合成吞掉渐变中段。
      // 重挂则直接对齐当前相位，短暂切换不额外等待。
      if (clock().primed || typeof requestAnimationFrame !== 'function') showFrame();
      else if (glowMount == null) glowMount = requestAnimationFrame(() => {
        // 此时续接按钮已经就绪，分帧准备纹理，不在挂载全窗层的同时编码。
        lightTexture(earlyGlow() ? 'mist-red' : 'mist');
        glowMount = requestAnimationFrame(showFrame);
      });
      return () => {
        if (!glowClients.delete(client)) return;
        refreshReflections();
        if (glowClients.size) return glowFrame?.setEarly(earlyGlow());
        cancelMount();
        if (!glowFrame) return;
        // 同一轮的严格模式重挂或会话切换不重复触发渐显。
        queueMicrotask(() => { if (!glowClients.size) glowFrame?.show(false); });
        function releaseFrame() {
          if (glowClients.size || !glowFrame) return;
          const remaining = paintAfter + switchSettle - performance.now();
          if (remaining > 0) glowRemoveTimer = setTimeout(releaseFrame, Math.ceil(remaining));
          else {
            glowFrame.remove();
            glowFrame = undefined;
          }
        }
        glowRemoveTimer = setTimeout(releaseFrame, 240);
      };
    }

    // 只量输入区的控件和已亮起的会话行。位置、颜色变化时重算，呼吸和移动交给合成动画。
    const reflectionMaps = new Map(), litRows = new Set();
    function refreshReflections() { for (const map of reflectionMaps.values()) map.schedule(); }
    function reflectList() { for (const map of reflectionMaps.values()) map.rowsChanged(); }
    function lightBox(node, css) {
      const r = node.getBoundingClientRect();
      if (!r.width || !r.height || r.right <= 0 || r.bottom <= 0 || r.left >= innerWidth || r.top >= innerHeight) return;
      css ??= getComputedStyle(node);
      if (css.visibility !== 'visible' || css.display === 'none') return;
      return { node, r, color: css.color, position: css.position, x: r.left + r.width / 2, y: r.top + r.height / 2 };
    }
    function distance(a, b) {
      return Math.hypot(Math.max(0, a.left - b.right, b.left - a.right), Math.max(0, a.top - b.bottom, b.top - a.bottom));
    }
    function incidence(target, source) {
      const a = target.r, b = source.r;
      const dx = (source.x - target.x) / (a.width + b.width), dy = (source.y - target.y) / (a.height + b.height);
      const edge = Math.max(Math.abs(dx), Math.abs(dy), .001);
      return `ellipse 110% 125% at ${Math.round(50 + 50 * dx / edge)}% ${Math.round(50 + 50 * dy / edge)}%`;
    }
    function setVar(node, key, value) {
      if (node.style.getPropertyValue(key) !== value) node.style.setProperty(key, value);
    }
    const tint = (color, amount) => `color-mix(in srgb,${color} ${(100 * amount).toFixed(2)}%,transparent)`;
    const spill = (face, color, amount) => `radial-gradient(${face},${tint(color, amount)},transparent 95%)`;
    function reflectionPart(map, name, enabled) {
      let part = map.querySelector(`.${name}`);
      if (!enabled) { part?.remove(); return; }
      if (!part) {
        part = rowElement('span', name);
        map.append(part);
      }
      return part;
    }
    function reflectControls(map, target, sources) {
      const near = [];
      let lamp, total = 0;
      for (const source of sources) {
        if (source === target) continue;
        const gap = distance(target.r, source.r), gain = 1 / (1 + (gap / 145) ** 2);
        if (source.auto) {
          lamp = source;
          setVar(map, '--mon-switch', source.color);
          setVar(map, '--mon-face', `radial-gradient(${incidence(target, source)},#000,#0009 46%,#0002 95%)`);
          setVar(map, '--ah-peak', String(Math.min(.52, gain * (source.hot ? .52 : .43))));
        } else {
          const amount = gain * source.power;
          if (amount < .006) continue;
          near.push({ face: incidence(target, source), color: source.color, amount });
          total += amount;
        }
      }
      // 限制中性色叠加，避免工具很多时底色发灰，也不让开关的红绿含义被反光冲掉。
      const scale = Math.min(1, .28 / (total || 1));
      setVar(map, '--mon-near', near.map(s => spill(s.face, s.color, s.amount * scale)).join(',') || 'none');
      map.toggleAttribute('data-switch', !!lamp);
      map.toggleAttribute('data-wave', !!lamp?.wave);
      reflectionPart(map, 'mon-glint', lamp);
    }
    function reflectRows(map, target, rows) {
      for (const tone of ['red', 'green']) {
        let nearest, gap = Infinity;
        for (const row of rows[tone]) {
          const d = distance(target.r, row.r);
          if (d < gap) { nearest = row; gap = d; }
        }
        const part = reflectionPart(map, `mon-ref-${tone}`, nearest);
        if (!part) continue;
        if (!part.dataset.tone) {
          part.classList.add('mon-ref-row');
          part.dataset.tone = tone;
        }
        part.style.backgroundImage = spill(incidence(target, nearest), nearest.color, .18 / (1 + (gap / 420) ** 2));
      }
    }
    function reflectFrame(map, target, frame) {
      if (!frame) {
        map.removeAttribute('data-frame');
        reflectionPart(map, 'mon-ref-comet', false);
        reflectionPart(map, 'mon-ref-bits', false);
        return;
      }
      const { r, border } = target, { box, red, blue } = frame;
      const edges = [r.top - box.top, box.right - r.right, box.bottom - r.bottom, r.left - box.left];
      const closest = Math.min(...edges), side = edges.indexOf(closest);
      const color = blue ? '#299cff' : red ? '#ff304c' : '#00d98c';
      const tone = blue ? 'blue' : red ? 'red' : 'green';
      if (map.dataset.frame !== tone) map.dataset.frame = tone;
      setVar(map, '--mon-rim', edges.map((gap, i) => {
        const weight = .21 / (1 + (gap / 96) ** 2);
        return `linear-gradient(${[180,270,0,90][i]}deg,${tint(color, weight)},transparent 92%)`;
      }).join(','));
      if (reflectionPart(map, 'mon-ref-comet', !blue && closest < 106)) {
        setVar(map, '--mon-orbit', `inset(${edges.map((gap, i) => `${6 - gap - border[i]}px`).join(' ')} round 14px)`);
        setVar(map, '--mon-core', red ? '#ffadbfad' : '#adffdaad');
        setVar(map, '--mon-mist', red ? '#ff204467' : '#00eb9667');
      }
      // 反射最近一边的方块，复用该边实际的纹理、方向和起始时间。
      const strip = frame.strips[side];
      const bits = reflectionPart(map, 'mon-ref-bits', strip && closest < 90 && frame.tile && frame.tile !== 'none');
      if (bits) {
        if (!bits.style.getPropertyValue('--mon-tile')) bits.style.setProperty('--mon-tile', frame.tile);
        // 与四条窗口边使用同一局部坐标系，始终沿纹理高 64px 的方向循环，而非横移 512px 宽的纹理。
        const prev = (side + 3) % 4;
        bits.style.left = side === 1 || side === 2 ? '100%' : '0';
        bits.style.top = side >= 2 ? '100%' : '0';
        bits.style.rotate = `${side * 90}deg`;
        bits.style.width = `${side % 2 ? target.height : target.width}px`;
        bits.style.height = `${(side % 2 ? target.width : target.height) + 64}px`;
        setVar(bits, '--mon-phase', `${-edges[prev] - border[prev]}px ${-edges[side] - border[side]}px`);
        bits.style.opacity = String(.19 * (1 - Math.max(0, closest) / 90));
        bits.style.animationDelay = strip.delay;
      }
      return strip?.start;
    }

    function frameLights(root) {
      const sidebar = root.closest('[data-sidebar-chat]');
      // 蓝框只会挂在对应宿主的直属层。:scope > 选择器在无蓝框时仍会搜索整段聊天历史。
      for (const wave of (sidebar ?? document.body).children) {
        if (wave.classList.contains('mon-child-wave')) return { box: wave.getBoundingClientRect(), blue: true, strips: [] };
      }
      if (sidebar) return;
      const frame = glowFrame?.frame;
      if (!frame?.isConnected || !glowClients.size) return;
      const strips = Array.from(frame.querySelectorAll('.mon-bit-edge'), edge => {
        const drift = edge.getAnimations({ subtree: true }).find(a => a.animationName === 'mon-inward');
        return { start: drift?.startTime, delay: getComputedStyle(edge).getPropertyValue('--delay') };
      });
      return { box: frame.getBoundingClientRect(), red: frame.hasAttribute('data-early'), strips,
        tile: frame.style.getPropertyValue('--ah-bits-0') };
    }
    const lightSurfaces = 'button,[role=button],[data-composer-stat]>span:not(.mon-light-map)';
    const lightControls = `${lightSurfaces},select,[role=combobox],progress,[role=progressbar],[role=meter]`;
    function controlLight(node) {
      const css = getComputedStyle(node), box = lightBox(node, css);
      if (!box || Number(css.opacity) === 0) return;
      const quick = node.classList.contains('mon-continue');
      const local = quick || !!node.closest('.dsh-auto-handoff'), auto = local && node.classList.contains('ah-auto');
      const hot = node.matches(':hover,:focus-visible,:active,[aria-pressed=true]:not(.ah-auto),[aria-expanded=true],[aria-busy=true]');
      const meter = node.matches('progress,[role=progressbar],[role=meter]');
      const filled = !['transparent','rgba(0, 0, 0, 0)'].includes(css.backgroundColor);
      const accent = 'var(--dsw-alias-brand-primary,#448aff)';
      const color = auto ? css.getPropertyValue('--ah-glow') : quick ? css.getPropertyValue('--mon-source')
        : meter ? (css.accentColor && css.accentColor !== 'auto' ? css.accentColor : accent)
        : hot && !filled ? accent : filled ? css.backgroundColor : css.color;
      const power = (quick ? hot ? .34 : .21 : hot ? .23 : meter ? .2 : filled ? .15 : .07) * Number(css.opacity);
      // select、进度条等原生替换元素只投光，不插入子节点。开关与宿主按钮的受光更弱。
      const receiver = node.matches(lightSurfaces) && !node.matches('input,svg') && !node.isContentEditable;
      if (!receiver) return { ...box, auto, hot, color, power, receiver };
      const { clientWidth: width, clientHeight: height, clientLeft: left, clientTop: top } = node;
      const border = [top, node.offsetWidth - width - left, node.offsetHeight - height - top, left];
      return { ...box, local, auto, hot, color, power, receiver, width, height, border, wave: auto && node.classList.contains('ah-ack') };
    }
    function composerRoot(group) {
      const dock = group.closest('[data-composer-dock],[data-composer-card]');
      if (dock?.parentElement) return dock.parentElement;
      const seat = group.closest('[data-composer-seat],[data-conversation-region=composer]');
      if (seat) return seat;
      // 旧壳没有 dock 标记时，只找紧邻编辑框的局部容器，不能扩大到聊天记录或整页。
      let node = group.parentElement;
      for (let i = 0; i < 4 && node && node !== document.body; i++, node = node.parentElement) {
        if (node.matches('main,[data-conversation-content],[data-conversation-scroll]') || node.querySelector('[role=log]')) break;
        if (node.querySelector('[data-composer-card],[data-composer-input],textarea,[contenteditable=true][role=textbox]')) return node;
      }
      return group;
    }
    // 权限在卡片内，开关在卡片下方；同一输入区的两处入口共用测量和动画层。
    function watchReflections(group) {
      const root = composerRoot(group), shared = reflectionMaps.get(root) ?? mountReflections(root);
      shared.count++;
      alignButtons(group);
      return () => { if (!--shared.count) shared.remove(); };
    }
    function mountReflections(root) {
      const forced = window.matchMedia('(forced-colors: active)'), maps = new Map();
      let pending, settleTimer, previous = [], reflected;
      const sameBox = (a, b) => a.left === b.left && a.top === b.top && a.width === b.width && a.height === b.height;
      function unchanged(s, i) {
        const p = previous[i];
        return p?.node === s.node && sameBox(s.r, p.r) && s.color === p.color && s.power === p.power &&
          s.auto === p.auto && s.hot === p.hot && s.wave === p.wave && s.local === p.local && s.receiver === p.receiver &&
          (!s.receiver || (maps.get(s.node)?.parentNode === s.node && s.width === p.width && s.height === p.height &&
            s.border.every((v, j) => v === p.border[j])));
      }
      function sameRows(rows, prior) {
        return rows.length === prior.length && rows.every((s, i) => s.color === prior[i].color && sameBox(s.r, prior[i].r));
      }
      function sameFrame(frame, prior) {
        return frame === prior || (frame && prior && frame.blue === prior.blue && frame.red === prior.red &&
          sameBox(frame.box, prior.box) && frame.tile === prior.tile && frame.strips.length === prior.strips.length &&
          frame.strips.every((s, i) => s.start === prior.strips[i].start && s.delay === prior.strips[i].delay));
      }
      function schedule(scrollOnly) {
        if (scrollOnly !== true) reflected = undefined; // 在排队检查前失效，同帧交互、变色、缩放始终优先。
        if (pending != null || settleTimer != null || document.hidden) return;
        const wait = paintAfter - performance.now();
        if (wait > 0) {
          settleTimer = setTimeout(() => { settleTimer = undefined; schedule(); }, Math.ceil(wait));
        } else pending = requestAnimationFrame(paint);
      }
      const resize = new ResizeObserver(schedule);
      resize.observe(root);
      function paint() {
        pending = undefined;
        if (!root.isConnected) return;
        if (paintAfter > performance.now()) return schedule();
        const sources = [], targets = new Map(), rows = { red: [], green: [] };
        if (!forced.matches) for (const node of root.querySelectorAll(lightControls)) {
          if (node.closest('[data-composer-overlay],[data-input-scroll],[contenteditable=true],[role=menu],[role=dialog],[hidden],[inert]')) continue;
          const source = controlLight(node);
          if (source) sources.push(source);
          if (source?.receiver) targets.set(node, source);
        }
        const frame = targets.size && frameLights(root);
        if (targets.size) for (const row of litRows) {
          const group = rows[row.dataset.tone], box = group && lightBox(row);
          if (box) group.push(box);
        }
        const changed = sources.length !== previous.length || !sources.every(unchanged);
        // 聊天滚动与流式跟随时，吸底输入栏常常原地不动。逐帧核对光源和位置，
        // 仅纯滚动且输入未变时由既有动画继续播放，不重写渐变、枚举映光层动画或重新校时。
        if (reflected && !changed && sameFrame(frame, reflected.frame) &&
            sameRows(rows.red, reflected.red) && sameRows(rows.green, reflected.green)) return;
        previous = sources;
        reflected = { frame, red: rows.red, green: rows.green };
        for (const [node, map] of maps) {
          if (targets.has(node)) continue;
          resize.unobserve(node);
          map.remove();
          maps.delete(node);
        }
        for (const [node, target] of targets) {
          const { auto, local } = target;
          let map = maps.get(node);
          if (!map) {
            map = rowElement('span', 'mon-light-map');
            map.setAttribute('aria-hidden', 'true');
            map.toggleAttribute('data-static', target.position === 'static');
            reflectionPart(map, 'mon-glass', true);
            maps.set(node, map);
            resize.observe(node);
          }
          map.style.opacity = auto ? '.32' : local ? '1' : '.55';
          if (changed) reflectControls(map, target, sources);
          reflectRows(map, target, rows);
          target.bitStart = reflectFrame(map, target, frame);
          if (map.parentNode !== node) node.append(map);
        }
        // 读完几何再写入，最后统一对相。侧栏与红框用文档原点，开关、绿框和流星用可变速时钟。
        if (!targets.size) return;
        const { start, orbitStart, orbitRate } = clock();
        for (const [node, { bitStart }] of targets) {
          for (const a of maps.get(node).getAnimations({ subtree: true })) {
            if (!a.animationName || a.animationName === 'mon-echo') continue;
            const comet = a.animationName === 'mon-ref-orbit';
            if (comet && a.playbackRate !== orbitRate) a.playbackRate = orbitRate;
            const origin = comet ? orbitStart : a.animationName === 'mon-ref-pulse' ? 0 : a.animationName === 'mon-ref-drift' ? bitStart : start;
            if (origin != null && (a.pending || a.startTime !== origin)) a.startTime = origin;
          }
        }
      }
      // 不观察编辑器文字，也不让本层的样式回写触发下一轮重排。
      const changes = new MutationObserver(batch => {
        for (const { target, type, addedNodes, removedNodes } of batch) {
          const ignored = target.closest('.mon-light-map,[data-input-scroll],[contenteditable=true]');
          if (ignored) {
            if (type === 'childList' && removedNodes.length && ignored.classList.contains('mon-light-map')) reflected = undefined;
            continue;
          }
          if (type !== 'childList' || changedNodes(addedNodes) || changedNodes(removedNodes)) return schedule();
        }
      });
      const changedNodes = nodes => Array.prototype.some.call(nodes, n => !n.classList?.contains('mon-light-map'));
      changes.observe(root, { subtree: true, childList: true, attributes: true, attributeFilter: [
        'class','hidden','disabled','aria-pressed','aria-expanded','aria-disabled','aria-busy','data-auto','data-sending','data-model-compact',
      ] });
      for (const node of [document.documentElement, document.body]) {
        changes.observe(node, { attributes: true, attributeFilter: ['class','style','data-theme','data-color-scheme'] });
      }
      const events = ['pointerover','pointerout','pointerdown','pointerup','focusin','focusout','transitionend'];
      // 列表滚动不改变输入区布局。滚动期间行灯照常更新，停稳后再量控件、计算反光和校时。
      let rowTimer;
      function rowsChanged() { if (rowTimer == null) schedule(); }
      function onScroll({ target }) {
        if (target === window || target.contains(root)) return schedule(true);
        // 长草稿内部滚动不移动工具栏；这些子树内的节点也不参与投光或受光。
        if (root.contains(target) && !target.closest('[data-input-scroll],[contenteditable=true]')) return schedule(true);
        for (const row of litRows) if (target.contains(row)) {
          clearTimeout(rowTimer);
          rowTimer = setTimeout(() => { rowTimer = undefined; schedule(); }, 80);
          break;
        }
      }
      const unbind = onEvents([root, events, schedule, true], [window, ['resize'], schedule], [document, ['visibilitychange'], schedule],
        [window, ['scroll'], onScroll, true], [forced, ['change'], schedule]);
      const entry = { count: 0, schedule, rowsChanged, remove() {
        if (reflectionMaps.get(root) !== entry || !reflectionMaps.delete(root)) return;
        changes.disconnect(); resize.disconnect();
        unbind();
        clearTimeout(rowTimer);
        clearTimeout(settleTimer);
        if (pending != null) cancelAnimationFrame(pending);
        for (const map of maps.values()) map.remove();
        maps.clear();
      } };
      reflectionMaps.set(root, entry);
      schedule();
      return entry;
    }

    function rowElement(tag, className, text = '') {
      const node = document.createElement(tag);
      node.className = className; node.textContent = text;
      if (tag === 'button') node.type = 'button';
      return node;
    }
    function postJSON(url, payload, signal) {
      return fetch(url, {
        method: 'POST', mode: 'same-origin', credentials: 'same-origin',
        headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(payload), signal,
      });
    }
    function onEvents(...groups) {
      const bind = method => {
        for (const [node, events, fn, options] of groups) for (const type of events) node[method](type, fn, options);
      };
      bind('addEventListener');
      return () => bind('removeEventListener');
    }
    const onReturn = fn => onEvents([window, ['focus'], fn], [document, ['visibilitychange'], fn]);
    function positionMenu(node, x, y) {
      const fit = (p, size, limit) => Math.max(6, Math.min(p, limit - size - 6)) + 'px';
      node.style.left = fit(x, node.offsetWidth, window.innerWidth);
      node.style.top = fit(y, node.offsetHeight, window.innerHeight);
    }

    const sessionMenuStyle = `
      .dsh-ah-session-menu { position:fixed; inset:auto; z-index:2147483647; pointer-events:auto; box-sizing:border-box;
        width:min(238px,calc(100vw - 12px)); max-height:calc(100dvh - 12px); overflow:auto; overscroll-behavior:contain;
        margin:0; padding:5px; color:var(--dsw-alias-label-primary,CanvasText); background:var(--dsw-alias-bg-base,Canvas);
        border:1px solid var(--dsw-alias-border-l3,#8885); border-radius:12px; box-shadow:0 8px 30px #0003; font:inherit; text-align:start; }
      .dsh-ah-session-menu strong,.dsh-ah-session-menu small { display:block; padding:5px 10px; font-size:12px; line-height:18px; }
      .dsh-ah-session-menu strong { overflow:hidden; white-space:nowrap; text-overflow:ellipsis; }
      .dsh-ah-session-menu small { overflow-wrap:anywhere; user-select:text; }
      .dsh-ah-session-menu small:empty { display:none; }
      .dsh-ah-session-menu button { display:block; width:100%; padding:6px 10px; margin:0; border:0; border-radius:7px;
        background:transparent; color:inherit; font:inherit; font-size:14px; line-height:20px; text-align:start; cursor:pointer; }
      .dsh-ah-session-menu button:disabled { opacity:.55; cursor:not-allowed; }
      .dsh-ah-session-menu button:enabled:is(:hover,:focus-visible) { background:var(--dsw-alias-interactive-bg-hover,#8994a126); }
      .dsh-ah-session-menu button:focus-visible { outline:2px solid var(--dsw-alias-brand-primary,currentColor); outline-offset:-2px; }
      .dsh-ah-session-menu button.mon-delete { color:var(--dsw-alias-state-error-primary,#d03046); }
    `;

    function popupMenu(row, point, title, label, current, onClose, setup, container = document.body) {
      const previous = document.activeElement;
      const node = rowElement('div', 'dsh-ah-session-menu');
      const notice = rowElement('small', '');
      const controller = new AbortController(), { signal } = controller;
      const capture = { capture: true, signal };
      node.setAttribute('role', 'menu');
      node.setAttribute('aria-label', label);
      notice.setAttribute('role', 'status');
      node.append(rowElement('style', '', sessionMenuStyle), rowElement('strong', '', title));
      function close(restore = false) {
        if (signal.aborted) return;
        controller.abort();
        cleanup?.();
        node.remove();
        onClose();
        if (restore) {
          const target = row.isConnected && row.tabIndex >= 0 ? row : previous;
          if (target?.isConnected) target.focus({ preventScroll: true });
        }
      }
      const position = () => positionMenu(node, point.x, point.y);
      function add(label, run) {
        const button = rowElement('button', '', label);
        button.setAttribute('role', 'menuitem');
        button.onclick = event => {
          event.stopPropagation();
          if (!signal.aborted && current()) void run(event);
          else close();
        };
        node.append(button);
        return button;
      }
      const cleanup = setup({ add, close, notice, position, signal });
      node.append(notice);
      const outside = event => { if (!event.composedPath().includes(node)) close(); };
      for (const type of ['pointerdown', 'click', 'focusin']) document.addEventListener(type, outside, capture);
      const anchor = row.getBoundingClientRect();
      window.addEventListener('scroll', event => {
        const next = row.getBoundingClientRect();
        if (anchor.top !== next.top || anchor.left !== next.left) outside(event);
      }, capture);
      for (const type of ['resize', 'blur', 'pagehide']) window.addEventListener(type, () => close(), { signal });
      window.addEventListener('keydown', event => {
        if (event.key === 'Tab') return close(true);
        if (!['Escape', 'ArrowUp', 'ArrowDown', 'Home', 'End'].includes(event.key)) return;
        event.preventDefault(); event.stopPropagation();
        if (event.key === 'Escape') return close(true);
        const items = [...node.querySelectorAll('button:enabled')];
        const index = items.indexOf(document.activeElement);
        const next = event.key === 'Home' ? 0 : event.key === 'End' ? items.length - 1
          : (index + (event.key === 'ArrowUp' ? -1 : 1) + items.length) % items.length;
        items[next].focus();
      }, capture);
      container.append(node);
      if (typeof node.showPopover === 'function') {
        node.setAttribute('popover', 'manual');
        try { node.showPopover(); } catch { node.removeAttribute('popover'); }
      }
      position();
      node.querySelector('button:enabled').focus({ preventScroll: true });
      return close;
    }

    // 宿主把普通的 removed 当作子代理休眠；只有删除接口确认的 ID 才能清出持久目录。
    function clearDeletedChildren(sessions, removed) {
      const { manager, list } = sessions;
      const keep = row => !removed.has(row.id);
      for (const store of manager?.projectionStores?.values() ?? []) {
        const key = 'subagentCatalog', row = store.rows?.get(key);
        if (!row?.value?.some(item => removed.has(item.id))) continue;
        // 相同水位的 apply 会被忽略；沿用原来的缓存类型和 seq，不抢占下一次宿主更新。
        store.rows.set(key, { ...row, value: row.value.filter(keep) });
        store.changed(key);
      }
      for (const id of removed) {
        manager?.addresses?.delete(id);
        manager?.recordMutation?.({ kind: 'remove', sessionId: id });
        sessions.handleSessionRemoved?.(id);
      }
      if (!list?.set) return;
      const state = list.getSnapshot(), byId = { ...state.byId }, projectionsBySession = { ...state.projectionsBySession };
      for (const id of removed) { delete byId[id]; delete projectionsBySession[id]; }
      for (const [id, snap] of Object.entries(projectionsBySession)) {
        const rows = snap.values?.subagentCatalog;
        if (!rows?.some(item => removed.has(item.id))) continue;
        const values = { ...snap.values, subagentCatalog: rows.filter(keep) };
        projectionsBySession[id] = { ...snap, values };
        if (byId[id]?.projectionValues) byId[id] = { ...byId[id], projectionValues: values };
      }
      list.set({ ...state, byId, projectionsBySession, ...(state.ids && { ids: state.ids.filter(id => !removed.has(id)) }) });
    }

    function childRowId(row, list) {
      if (!row || row.closest('[inert],[aria-hidden=true]')) return;
      if (row.hasAttribute('data-activity-row')) {
        const id = row.dataset.activityRow;
        if (row.closest('[data-session-panel-activities="subagents"]') && list?.getSnapshot()?.byId?.[id]?.origin === 'subagent') return id;
        return;
      }
      const marker = row.querySelector('template[data-mon-child]');
      if (marker?.closest('[role=treeitem]') === row) return marker.dataset.monChild;
      const key = row.dataset.rowKey;
      const id = key?.startsWith('session:') ? key.slice(8) : row.dataset.sessionId;
      if (id && list?.getSnapshot()?.byId?.[id]?.origin === 'subagent') return id;
    }

    function leaveDeletedViews(ctx, removed) {
      const sessions = ctx.sessions, rows = sessions.list?.getSnapshot()?.byId ?? {};
      const workspace = ctx.get?.('uiWorkspace') ?? ctx.uiWorkspace;
      const current = workspace?.mainReference?.sessionId ?? workspace?.selection?.getSnapshot()?.sessionId
        ?? [...removed].find(id => rows[id]?.retainedBy?.mainView);
      if (current && removed.has(current)) {
        let parent = current;
        while (removed.has(parent)) parent = rows[parent]?.parentId ?? sessions.subagentAddress?.(parent)?.parentSessionId;
        if (parent) void workspace?.openSession?.(sessions.subagentAddress?.(parent) ?? parent);
        else workspace?.clearMain?.();
      }
      const side = ctx.get?.('sidebarRight');
      for (const owner of side?.adopted?.keys() ?? []) {
        for (const tab of side.tabsIn(owner)) {
          if (tab.kind !== 'subagentchat') continue;
          const child = /^dsh-resource:\/\/subagentchat\/session\/([^?]+)/.exec(tab.contentId)?.[1];
          if (child && removed.has(decodeURIComponent(child))) side.closeIn(owner, tab.id);
        }
      }
    }

    function installChildMenus(ctx, modules, otherMenu) {
      const list = ctx.sessions?.list, pending = new Map();
      const enabled = () => !modules.enabled || modules.enabled('manualDelete');
      let dismiss, alert, timer, channel, release;
      function clearAlert() { clearTimeout(timer); alert?.remove(); alert = undefined; }
      function releasePointer() { release?.(); release = undefined; }
      function keepTree(panel, { clientX, clientY }) {
        // 菜单消失、列表变短时，浏览器会在同一坐标补发 out，React 据此触发悬停收起。
        // 只忽略这类原地移出；用户再次移动或操作时立即交还原生行为。
        releasePointer();
        const leave = event => {
          if (Math.floor(event.clientX) === clientX && Math.floor(event.clientY) === clientY &&
              event.relatedTarget && !panel.contains(event.relatedTarget)) event.stopPropagation();
        };
        release = onEvents([panel, ['pointerout', 'mouseout'], leave],
          [window, ['pointermove', 'pointerdown', 'keydown'], releasePointer, true], [window, ['blur'], releasePointer]);
      }
      function receive(ids) {
        if (!Array.isArray(ids) || !ids.length || ids.some(id => typeof id !== 'string' || !id)) return;
        const removed = new Set(ids);
        leaveDeletedViews(ctx, removed);
        clearDeletedChildren(ctx.sessions, removed);
      }
      if (typeof window.BroadcastChannel === 'function') {
        channel = new window.BroadcastChannel('@local/dsh-auto-resume:deleted-children');
        channel.onmessage = event => receive(event.data);
      }
      async function remove(sessionId, title) {
        if (pending.has(sessionId)) return;
        clearAlert();
        const controller = new AbortController();
        pending.set(sessionId, controller);
        try {
          const response = await postJSON('api/auto-resume', { action: 'deleteSubagent', sessionId }, controller.signal);
          const data = await response.json().catch(() => null);
          if (controller.signal.aborted) return;
          if (!response.ok || !data?.ok || !Array.isArray(data.removed) || !data.removed.includes(sessionId)) {
            throw new Error(data?.error || '未收到有效删除结果，请刷新列表核对。');
          }
          receive(data.removed);
          channel?.postMessage(data.removed);
        } catch (error) {
          if (controller.signal.aborted) return;
          clearAlert();
          alert = rowElement('div', 'mon-child-delete-error', `${title}：${error.message || error}`);
          alert.setAttribute('role', 'alert');
          alert.style.cssText = 'position:fixed;bottom:24px;left:50%;transform:translateX(-50%);z-index:2147483647;max-width:min(480px,90vw);padding:10px 16px;border-radius:10px;background:var(--dsw-alias-bg-base,Canvas);color:var(--dsw-alias-state-error-primary,#d03046);box-shadow:0 3px 15px #0003;overflow-wrap:anywhere;pointer-events:none';
          document.body.append(alert);
          timer = setTimeout(clearAlert, 5000);
        } finally { pending.delete(sessionId); }
      }
      function open(event) {
        const target = event.target;
        if (!target?.closest || target.closest('input,textarea,select,[contenteditable]:not([contenteditable=false]),[role=textbox],.dsh-ah-session-menu')) return;
        const row = target.closest('[data-activity-row],[role=treeitem]');
        const id = childRowId(row, list);
        dismiss?.();
        if (!id) return otherMenu?.(event);
        if (!enabled()) return;
        event.preventDefault(); event.stopImmediatePropagation();
        if (pending.has(id)) return;
        const summary = list?.getSnapshot()?.byId?.[id];
        const title = summary?.displayTitle || summary?.title || row.getAttribute('aria-label') || id;
        let point = { x: event.clientX, y: event.clientY };
        if (event.button !== 2 && !point.x && !point.y) {
          const rect = row.getBoundingClientRect();
          point = { x: rect.left, y: rect.bottom };
        }
        // 菜单仍在浏览器顶层展示，但属于原生目录，移入菜单和按下删除都不算离开目录。
        const tree = row.querySelector('template[data-mon-child]') && row.closest('[role=tree]');
        const current = () => enabled() && (!row.isConnected || childRowId(row, list) === id);
        dismiss = popupMenu(row, point, title, '子代理操作：' + title, current, () => { dismiss = undefined; }, ({ add, close }) => {
          const item = add('删除子代理', event => {
            if (tree && event.detail) keepTree(tree.parentElement, event);
            close(!!tree);
            void remove(id, title);
          });
          item.className = 'mon-delete';
          item.title = '停止并删除此子代理及其后代';
          return modules.subscribe(() => { if (!enabled()) close(); });
        }, tree?.parentElement);
      }
      const off = onEvents([typeof window.addEventListener === 'function' ? window : document, ['contextmenu'], open, true]);
      return () => {
        off();
        dismiss?.(); releasePointer(); clearAlert(); channel?.close();
        for (const controller of pending.values()) controller.abort();
        pending.clear();
      };
    }

    const rowBoundary = '[role=treeitem],[data-row-key]';

    const directoryIndexes = new WeakMap();
    function directories(projections) {
      const saved = directoryIndexes.get(projections);
      if (saved) return saved;
      const index = { catalogs: [] };
      if (!projections) return index;
      for (const id in projections) {
        const values = projections[id].values;
        if (values?.subagentCatalog?.length) index.catalogs.push(id);
      }
      directoryIndexes.set(projections, index);
      return index;
    }

    function sessionLights(sessions, modules) {
      const list = sessions?.list, rows = new Map(), names = new Map();
      const reads = new Set(), waiting = new Set();
      // 多个冷子项逐条补齐时，不让每个结果都把后面所有行往上推一次。
      // 只合并这批首次拿到步数的沉底动作；已有数据、运行状态和灯色始终实时更新。
      const orderReaders = new Set();
      let batch, batchTimer, pending;
      function subscribeOrder(fn) { orderReaders.add(fn); return () => orderReaders.delete(fn); }
      function orderBatch() { return batch; }
      function publishOrder(next) {
        clearTimeout(batchTimer);
        batch = next;
        pending = next?.size;
        invalidatePanel();
        for (const fn of orderReaders) fn();
      }
      function settleOrder(snapshot) {
        let left = 0;
        for (const id of batch) {
          if (rows.has(id) && activityOf(snapshot, id)?.ownSteps == null &&
              (reads.has(id) || waiting.has(id) || snapshot.projectionsBySession?.[id]?.state === 'loading')) left++;
        }
        if (!left) return publishOrder();
        // 从实际收到结果开始计时，不把首次挂载或首条投影的等待时间算进合并窗口。
        if (left === pending) return;
        pending = left;
        clearTimeout(batchTimer);
        batchTimer = setTimeout(() => publishOrder(), 150);
      }
      function stageOrder(first) {
        if (batch || !list || first.length < 2) return;
        const state = list.getSnapshot(), ids = new Set();
        for (const { id } of first) {
          if ((reads.has(id) || waiting.has(id) || state.projectionsBySession?.[id]?.state === 'loading') &&
              activityOf(state, id)?.ownSteps == null) ids.add(id);
        }
        if (ids.size < 2) return;
        publishOrder(ids);
      }
      // 只刷新前端时，旧后台的 monActivity 没有本段字段。复用当前会话按钮已取得的
      // 真实进度，按会话记住本段起点；不为其他行发 status，也不借用父会话的计数。
      const bases = new Map(), readers = new Set();
      function remember(id, progress) {
        if (!Number.isSafeInteger(progress?.totalSteps) || !Number.isSafeInteger(progress.steps)) return;
        const base = progress.totalSteps - progress.steps;
        const previous = bases.get(id);
        if (base < 0 || progress.steps < 0 || (previous?.base === base && previous.total === progress.totalSteps)) return;
        bases.set(id, { base, total: progress.totalSteps });
        for (const read of readers) read();
        if (rows.has(id)) schedule();
      }
      function segment(id, activity) {
        if (activity?.segmentSteps !== undefined) return activity.segmentSteps;
        const known = bases.get(id);
        if (known && Number.isSafeInteger(activity?.ownSteps)) return Math.max(activity.ownSteps, known.total) - known.base;
      }
      function subscribeSegments(read) { readers.add(read); return () => readers.delete(read); }
      let unsubscribe, scheduled = false, closed = false;
      const checks = new Map();
      let checkTimer, checking, dirty = false;
      let rule = modules.getSnapshot(), segmented = usesSegments(modules);
      const stopRule = modules.subscribe(() => {
        const next = modules.getSnapshot(), mode = usesSegments(modules);
        const changed = next.minimumSteps !== rule.minimumSteps || (next.minimumTurns ?? 1) !== (rule.minimumTurns ?? 1);
        rule = next;
        if (changed) invalidatePanel();
        else if (mode !== segmented) schedule();
        segmented = mode;
        if (!changed) return;
        checking?.abort();
        checking = undefined;
        checks.clear();
        for (const record of rows.values()) record.version = undefined;
      });
      function alertRow(record, shortfall) {
        // 核验仍不足时也通知当前浮层；其余同色行无需重绘。
        if (!record.shortfall && !shortfall) return;
        record.shortfall = shortfall;
        for (const notify of record.views) notify(shortfall ? 'shortfall' : record.value);
      }
      function queueChecks() {
        if (closed || checking || checkTimer != null || (!dirty && !checks.size) || document.hidden) return;
        // 合并滚动、投影加载及同轮结算通知。仅在有变更时发起，不做周期轮询。
        checkTimer = setTimeout(readChecks, 100);
      }
      async function readChecks() {
        checkTimer = undefined;
        if (closed || document.hidden) return;
        if (dirty) inspect(list.getSnapshot());
        if (!checks.size) return;
        const batch = [];
        for (const pair of checks) if (batch.push(pair) === 10) break;
        const ids = batch.map(([id]) => id);
        for (const id of ids) checks.delete(id);
        const controller = checking = new AbortController();
        const timeout = setTimeout(() => controller.abort(), 12000);
        let confirmed, ownSteps;
        try {
          const response = await postJSON('api/auto-resume', { action: 'sidebarShortfalls', ids }, controller.signal);
          const data = response.status === 200 && await response.json();
          if (Array.isArray(data?.shortfallIds)) {
            confirmed = new Set(data.shortfallIds);
            ownSteps = data.ownSteps;
          }
        } catch { /* 旧后台、失败或证据未知不报警。 */ }
        finally { clearTimeout(timeout); }
        if (checking !== controller || closed) return;
        checking = undefined;
        if (dirty) inspect(list.getSnapshot());
        for (const [id, version] of batch) {
          const record = rows.get(id);
          // 同一 ID 在途变更时已排入下一批；行卸载、复用后也不接收旧结果。
          if (record?.version !== version) continue;
          if (confirmed && !controller.signal.aborted) {
            const steps = ownSteps && Object.hasOwn(ownSteps, id) ? ownSteps[id] : undefined;
            if (record.ownSteps !== steps) { record.ownSteps = steps; schedule(); }
          }
          alertRow(record, !controller.signal.aborted && confirmed?.has(id) === true);
        }
        queueChecks();
      }
      function forget(id, record) {
        checks.delete(id);
        record.version = undefined;
        alertRow(record, false);
      }
      function inspect(snapshot) {
        dirty = false;
        const versions = new Map(), byId = snapshot?.byId;
        // 宿主每次重建行摘要，但只在投影变化时更换 values。子代理也会通过列表单独更新。
        function stamp(version, item) {
          const p = snapshot.projectionsBySession?.[item.id];
          // 切换焦点只改变 mainView，不改变自身步数、轮数或完成状态。
          version.push(item.id, item.running, item.updatedAt, item.seq, p?.values ?? item.projectionValues);
          return version;
        }
        for (const [id, record] of rows) {
          if (!record.views.size) continue;
          // 模型切走、行被移除或投影失效时同时撤销旧提醒和在途版本。
          if (!record.canCheck || !byId?.[id] || !/^[a-zA-Z0-9_-]{1,160}$/.test(id)) forget(id, record);
          else versions.set(id, stamp([], byId[id]));
        }
        if (!versions.size) return;
        const parents = new Set();
        for (const id in byId) {
          const child = byId[id];
          if (child?.origin !== 'subagent' || child.removed) continue;
          const parent = child.parentId ?? child.parentSessionId;
          const version = versions.get(parent);
          if (version) { parents.add(parent); stamp(version, child); }
        }
        for (const [id, version] of versions) {
          const record = rows.get(id), prev = record.version;
          // 没有常规灯色时，有直属子仍要查；没有任何统计和子记录的空行不发请求。
          if (!record.value && record.ownSteps !== null && !parents.has(id)) {
            const values = snapshot.projectionsBySession?.[id]?.values ?? byId[id].projectionValues;
            const total = activityOf(snapshot, id)?.ownSteps ?? values?.sessionStats?.steps;
            if (!Number.isSafeInteger(total) || total < 0) { forget(id, record); continue; }
          }
          if (prev?.length === version.length && version.every((v, i) => prev[i] === v)) continue;
          record.version = version;
          checks.set(id, version);
        }
      }
      function schedule() {
        if (closed || scheduled) return;
        scheduled = true;
        queueMicrotask(refresh);
      }
      function pump() {
        while (!closed && reads.size < 4 && waiting.size) {
          const id = waiting.values().next().value;
          waiting.delete(id);
          const record = rows.get(id);
          if (!record || reads.has(id)) continue;
          reads.add(id);
          record.attempted = true;
          Promise.resolve().then(() => {
            if (!closed && rows.has(id)) return sessions.refreshProjections(id);
          }).catch(() => { record.failed = true; }).finally(() => { reads.delete(id); schedule(); });
        }
      }
      // 同一提供商共享显示名查询；异步完成只重新读取最新快照，绝不直接点亮旧 DOM。
      function matches(route, record) {
        const model = route?.model, provider = route?.provider;
        if (typeof model !== 'string' || !model.trim()) return false;
        // 客户端独立加载，与 modules/swarm 的 promptModel 保持一致；别名由同一谓词核对显示名。
        if (record.model !== model) {
          record.model = model;
          const leaf = model.slice(model.lastIndexOf('/') + 1).trim();
          record.direct = /(?:^|[: ])gemini[- ]4[- ]neon[- ]high(?: (?:free|freeslow|模型))?$/i.test(leaf) ||
            /(?:^|[: _-])(?:v?6\.3[- _]*astra|astra[- _]*(?:fast[- _]+)?v?6\.3)(?:[- _](?:fast|free|freeslow|模型))?$/i.test(leaf);
        }
        if (record.direct) return true;
        if (typeof provider !== 'string' || !provider.trim()) return false;
        const cached = names.get(provider);
        if (cached && cached.until > Date.now()) return cached.ids.has(model);
        const controller = new AbortController();
        const entry = { controller, ids: new Set(), until: Infinity };
        names.set(provider, entry);
        const timer = setTimeout(() => controller.abort(), 5000);
        postJSON('api/auto-resume', { action: 'sidebarModels', provider }, controller.signal).then(async response => {
          const data = response.ok && await response.json();
          if (controller.signal.aborted || data?.provider !== provider || !Array.isArray(data.ids)) return;
          entry.ids = new Set(data.ids);
        }).catch(() => {}).finally(() => {
          clearTimeout(timer);
          entry.until = Date.now() + 60000;
          schedule();
        });
        return false;
      }
      function check(snapshot, id, record) {
        const item = snapshot?.byId?.[id], p = snapshot?.projectionsBySession?.[id];
        const child = item?.origin === 'subagent';
        if (!child) record.canCheck = false;
        if (!item || item.id !== id || item.removed || item.origin === 'side' || child !== record.child ||
            item.formatStatus === 'migration-required' || p?.state === 'migration-required') return false;
        const values = p?.values ?? item.projectionValues;
        const activity = activityOf(snapshot, id);
        // 核验返回的 ownSteps 是分支累计值，不能覆盖本段，也不能拿父会话步数代替子代理步数。
        const legacy = segmented && activity && !Object.hasOwn(activity, 'segmentSteps');
        const steps = segmented ? segment(id, activity) ?? (legacy ? activity.ownSteps : undefined)
          : child ? activity?.ownSteps : record.ownSteps === undefined ? values?.sessionStats?.steps : record.ownSteps;
        const selection = values?.modelSelection;
        if (!child && selection && !matches(selection.next ?? selection.lastUsed, record)) return false;
        const missing = ((segmented || child) && steps == null) ||
          (!child && p?.state !== 'ready' && (p?.error || !selection || (!segmented && !values?.sessionStats)));
        if (missing && p?.state !== 'loading' && !record.attempted && !reads.has(id) &&
            typeof sessions.refreshProjections === 'function') waiting.add(id);
        if ((!child && !selection) || p?.error || p?.state === 'error') return false;
        // 主行的红绿提醒来自后台核验，不以本段步数已返回或常规绿框已显示为前提。
        if (!child) record.canCheck = true;
        else if (activity) {
          // 先看自身累计，不能把步数已过线、轮数仍不足的子代理归入可隐藏的绿框。
          const turns = childTurns(activity, values, item.projectionValues);
          if (belowLimit(activity.ownSteps, rule.minimumSteps ?? defaultSteps) || belowLimit(turns, rule.minimumTurns ?? 1)) return 'red';
        }
        if ((record.failed && missing) || !Number.isSafeInteger(steps) || steps < 0) return false;
        return earlyCount(steps, rule.minimumSteps) ? 'red' : 'green';
      }
      function refresh() {
        scheduled = false;
        if (closed || (!rows.size && !panel.size && !batch)) return;
        const snapshot = list?.getSnapshot();
        if (batch) settleOrder(snapshot);
        if (panelDirty) qualifyPanel(snapshot);
        waiting.clear();
        for (const [id, record] of rows) {
          const next = check(snapshot, id, record);
          if (record.views.size) {
            if (record.canCheck) dirty = true;
            else forget(id, record);
          }
          if (record.value === next) continue;
          record.value = next;
          for (const notify of record.listeners) notify(next);
          if (!record.shortfall) for (const notify of record.views) notify(next);
        }
        queueChecks();
        pump();
      }
      function retry() {
        if (document.hidden) return;
        for (const record of rows.values()) {
          record.attempted = record.failed = false;
          record.version = undefined;
        }
        schedule();
      }
      // 0.4 的活动面板会按状态、时间再次排序。只分隔已达标的 done 行，保持宿主组内次序。
      let panel = new Set(), panelDirty = false;
      function invalidatePanel() { panelDirty = true; schedule(); }
      function qualifyPanel(snapshot) {
        panelDirty = false;
        for (const row of panel) {
          const id = row.dataset.activityRow;
          const done = !batch?.has(id) && finishedChild(snapshot, id, rule.minimumSteps ?? defaultSteps, rule.minimumTurns ?? 1, false);
          if (row.hasAttribute('data-mon-qualified') !== done) row.toggleAttribute('data-mon-qualified', done);
        }
      }
      function orderPanel(next) {
        if (!next.size && !panel.size) return;
        for (const row of panel) if (!next.has(row)) row.removeAttribute('data-mon-qualified');
        panel = next;
        if (panel.size && list) { connect(); qualifyPanel(list.getSnapshot()); }
        else if (!rows.size) disconnect();
      }
      function connect() {
        if (unsubscribe) return;
        const off = list.subscribe?.(invalidatePanel), unbind = onReturn(retry);
        unsubscribe = () => { off?.(); unbind(); };
      }
      function watch(id, notify, sidebar = false, child = false) {
        if (closed || !id || !list) return () => {};
        connect();
        let record = rows.get(id);
        if (!record) {
          rows.set(id, record = { child, listeners: new Set(), views: new Set() });
          if (child) {
            record.value = check(list.getSnapshot(), id, record);
            if (waiting.has(id)) pump();
          }
        }
        if (!child) schedule();
        const group = sidebar ? record.views : record.listeners;
        group.add(notify);
        if (record.value !== undefined) notify(sidebar && record.shortfall ? 'shortfall' : record.value);
        return () => {
          group.delete(notify);
          if (!record.views.size) forget(id, record);
          if (!record.listeners.size && !record.views.size) {
            rows.delete(id);
            if (batch?.has(id)) schedule();
          }
          if (!rows.size && !panel.size) disconnect();
        };
      }
      function disconnect() {
        unsubscribe?.();
        unsubscribe = undefined;
        clearTimeout(checkTimer);
        checkTimer = undefined;
        checking?.abort();
        checking = undefined;
        checks.clear();
        waiting.clear();
      }
      return { watch, orderPanel, stageOrder, subscribeOrder, orderBatch, remember, segment, subscribeSegments, close() {
        closed = true;
        clearTimeout(batchTimer);
        batch = undefined;
        orderReaders.clear();
        bases.clear();
        readers.clear();
        stopRule();
        disconnect();
        for (const entry of names.values()) entry.controller.abort();
        names.clear();
        rows.clear();
      } };
    }

    // 不占用宿主的 ::before/::after（拖放提示），不重写选中底色、焦点轮廓或左右缩进。
    const rowStyle = `
      /* 桌面目录带侧开按钮的行：按钮 28px 加上下边距共 36px，外层另有 12px 内边距。
         只跳过屏外行的内部布局，保留整棵树、分支和原生键盘导航；新版标题可折行，不预估高度。 */
      [role=tree][class*="_menuBody"] [role=treeitem][aria-level]:has([class*="_sidebarButton"]) {
        content-visibility:auto; contain-intrinsic-block-size:auto 36px; }
      [data-session-panel-activities="subagents"] ul:has(> li[data-activity-item]) { reading-flow:flex-visual; }
      /* 让每行操作按钮的层级在本行内结算，避免滚动时跨整张活动列表重算合成顺序。 */
      [data-session-panel-activities="subagents"] li[data-activity-item] { isolation:isolate; }
      [data-session-panel-activities="subagents"] li[data-activity-item]:has([data-activity-status=done][data-mon-qualified]) { order:1; }
      :where([role=treeitem], [data-row-key], [data-session-id]):where(:has(> .mon-row-light)) { position:relative; }
      .mon-row-light, .mon-row-light * { pointer-events:none !important; user-select:none; }
      .mon-row-light { --mon-line:#cb5360; --mon-lit:#df737d; --mon-hot:#efa9b1; --mon-base:20%;
        position:absolute; inset:var(--mon-top,0px) 1px var(--mon-bottom,0px); display:block;
        box-sizing:border-box; overflow:clip; border-radius:9px; color:var(--mon-line);
        box-shadow:inset 0 0 0 1px color-mix(in srgb,currentColor var(--mon-base),transparent); }
      .mon-row-light[data-tone=green] { --mon-line:#0bff68; }
      :focus-visible > .mon-row-light { inset:2px; }
      :focus-visible + * > .mon-row-light { top:0; }
      :where([role=treeitem], [data-row-key], [data-session-id]):has(+ :focus-visible) > .mon-row-light { bottom:0; }
      /* 子代理绿边只缩进绝对定位的装饰层，原生行高、间距、缩进和点击区均不变。 */
      .mon-row-light[data-child][data-tone=green] { inset:3px; border-radius:16px; }
      .mon-row-light[data-child][data-tone=green] > .mon-row-flare {
        box-shadow:inset 0 0 0 1.5px color-mix(in srgb,currentColor 86%,transparent),inset 0 0 5px color-mix(in srgb,currentColor 32%,transparent); }
      /* 通过绿框常亮；只有红框整层呼吸，流光和方块跟随明灭。 */
      @media (forced-colors:none) {
        .mon-row-light { padding:5px; mask:linear-gradient(#000 0 0) content-box,linear-gradient(#000 0 0);
          mask-composite:exclude; }
        .mon-row-light[data-tone=red] { animation:mon-row-pulse 2s ease-in-out infinite; }
        .mon-row-light:not([data-tone=red]) .mon-row-track { display:none; }
        /* 不足提醒每半秒一拍：停色 240ms，缓入缓出换色 260ms。只保留细描边和淡光晕。 */
        .mon-row-light[data-tone=shortfall] { animation:mon-row-shortfall 1s ease-in-out infinite; }
        .mon-row-light[data-tone=shortfall] .mon-row-flare {
          box-shadow:inset 0 0 0 2px currentColor,inset 0 0 7px 1px color-mix(in srgb,currentColor 30%,transparent); }
      }
      @keyframes mon-row-shortfall {
        0%,24%,100% { color:var(--mon-line); }
        50%,74% { color:#269362; }
      }
      .mon-row-flare { position:absolute; inset:0; border-radius:inherit; color:inherit;
        box-shadow:inset 0 0 0 2px currentColor,inset 0 0 9px 1px color-mix(in srgb,currentColor 68%,transparent); }
      /* 圆角轮廓固定；只移动一条四级亮度的短光带，不在每帧重绘每行的 SVG 描边。 */
      .mon-row-track { position:absolute; inset:0; border-radius:inherit; padding:2px; box-sizing:border-box;
        container-type:size; mask:linear-gradient(#000 0 0) content-box,linear-gradient(#000 0 0); mask-composite:exclude; }
      .mon-row-track::before { content:''; position:absolute; top:-7px; left:0; height:14px; width:calc(16% + 4px);
        border-radius:2px; transform-origin:0 50%; animation:mon-row-trail 3.8s linear infinite;
        background:linear-gradient(to right,var(--mon-hot) 14%,var(--mon-lit) 16% 43%,
          color-mix(in srgb,var(--mon-lit) 65%,transparent) 45% 71%,color-mix(in srgb,var(--mon-lit) 22%,transparent) 73%,transparent); }
      .mon-row-bits { display:none; position:absolute; z-index:1; inset:2px 5px auto; height:5px; overflow:clip;
        mask-image:linear-gradient(#000e 10%,transparent); }
      .mon-row-light[data-tone=red] > .mon-row-bits { display:block; }
      [data-mon-scrolling] .mon-row-light[data-child] :is(.mon-row-track,.mon-row-bits) { display:none; }
      .mon-row-bits::before { content:''; position:absolute; inset:-10px 0 0;
        background:url("data:image/svg+xml,%3Csvg xmlns='http://www.w3.org/2000/svg' width='80' height='10'%3E%3Cpath fill='%23ff3151' d='M0 0h2v2H0zM5 7h1v1H5zM10 4h1v1h-1zM14 1h2v2h-2zM17 4h1v1h-1zM23 7h2v2h-2zM29 3h1v1h-1zM34 1h1v1h-1zM37 6h1v1h-1zM41 2h2v2h-2zM50 6h1v1h-1zM54 4h1v1h-1zM61 1h1v1h-1zM68 5h2v2h-2zM72 2h1v1h-1zM76 7h1v1h-1z'/%3E%3C/svg%3E");
        animation:mon-row-bits 1.55s linear infinite; }
      .mon-row-bits:last-child { inset:auto 5px 2px; transform:rotate(180deg); }
      .mon-row-bits:last-child::before { animation-delay:-.75s; }
      @keyframes mon-row-bits { to { transform:translateY(10px); } }
      @keyframes mon-row-trail {
        0%   { transform:translate(9px,1px) rotate(0deg); }
        1%   { transform:translate(3.34px,3.34px) rotate(-45deg); }
        2%   { transform:translate(1px,9px) rotate(-90deg); }
        5%   { transform:translate(1px,calc(100cqh - 5px)) rotate(-90deg); }
        6%   { transform:translate(3.34px,calc(100cqh + .66px)) rotate(-135deg); }
        7%   { transform:translate(9px,calc(100cqh + 3px)) rotate(-180deg); }
        50%  { transform:translate(calc(100cqw - 5px),calc(100cqh + 3px)) rotate(-180deg); }
        51%  { transform:translate(calc(100cqw + .66px),calc(100cqh + .66px)) rotate(-225deg); }
        52%  { transform:translate(calc(100cqw + 3px),calc(100cqh - 5px)) rotate(-270deg); }
        55%  { transform:translate(calc(100cqw + 3px),9px) rotate(-270deg); }
        56%  { transform:translate(calc(100cqw + .66px),3.34px) rotate(-315deg); }
        57%  { transform:translate(calc(100cqw - 5px),1px) rotate(-360deg); }
        100% { transform:translate(9px,1px) rotate(-360deg); }
      }
      @keyframes mon-row-pulse { 0%,100% { opacity:1; } 50% { opacity:0; } }
      ${reduced} .mon-row-light { --mon-base:28%; }
      ${reduced} .mon-row-track::before { animation-duration:7.6s; }
      ${reduced} .mon-row-bits::before { animation-duration:3.1s; }
      @media (forced-colors:active) {
        .mon-row-flare, .mon-row-light[data-tone=red] > .mon-row-bits { display:none; }
        .mon-row-light { border:2px solid Highlight; }
        .mon-row-light[data-tone=green] { border:1px dashed CanvasText; }
        .mon-row-light[data-tone=shortfall] { border:4px double Highlight; }
      }
      .mon-row-reasons {
        --paper:var(--dsw-alias-bg-layer-1,var(--dsw-alias-bg-base,Canvas)); --ink:var(--dsw-alias-label-primary,CanvasText);
        --muted:color-mix(in srgb,var(--ink) 68%,var(--paper)); --rule:color-mix(in srgb,var(--ink) 12%,transparent);
        --warn:color-mix(in srgb,#ff654d 60%,var(--ink));
        box-sizing:border-box; position:fixed; z-index:110; width:min(304px,calc(100vw - 16px));
        padding:0 14px; overflow:auto; overscroll-behavior:contain; scrollbar-width:thin; border:1px solid var(--rule);
        border-radius:14px; background:var(--paper); color:var(--ink); box-shadow:0 10px 32px #0b15251f,0 2px 6px #0b152512;
        font:400 13px/19px 'Segoe UI','Microsoft YaHei UI',sans-serif; font-variant-numeric:tabular-nums;
        text-align:start; white-space:normal; overflow-wrap:anywhere; user-select:text; }
      .mon-reason-head,.mon-reason-name { display:flex; align-items:baseline; justify-content:space-between; gap:4px 10px; }
      .mon-reason-head { position:sticky; top:0; z-index:1; flex-wrap:wrap; padding:11px 0 9px; background:var(--paper); border-bottom:1px solid var(--rule); }
      .mon-reason-head b { font-size:14px; font-weight:600; }
      .mon-reason-head b::before { content:''; display:inline-block; width:7px; height:7px; border-radius:50%; background:var(--warn); margin:0 7px 2px 1px; }
      .mon-reason-head span { font-size:12px; color:var(--muted); }
      .mon-row-reason { padding:10px 0 11px; }
      .mon-row-reason + .mon-row-reason { border-top:1px solid var(--rule); }
      .mon-reason-name bdi { font-weight:600; }
      .mon-reason-name span { color:var(--muted); font:12px/17px ui-monospace,Consolas,monospace; flex:none; max-width:45%; }
      .mon-reason-stats { display:grid; grid-template-columns:repeat(auto-fit,minmax(min(116px,100%),1fr)); gap:5px 12px; margin-top:6px; }
      .mon-reason-stats > span { display:flex; flex-wrap:wrap; align-items:center; gap:3px 7px; color:var(--muted); }
      .mon-reason-stats em { font-size:12px; line-height:18px; font-weight:500; font-style:normal; }
      .mon-reason-stats [data-short] { color:var(--ink); }
      .mon-reason-stats [data-short] em { padding:0 6px; border-radius:6px; font-weight:600; color:var(--warn); background:color-mix(in srgb,var(--warn) 10%,transparent); }
      @media (forced-colors:active) {
        .mon-row-reasons { border-color:CanvasText; }
        .mon-reason-stats [data-short] em { outline:1px solid Highlight; }
      }
    `;
    function rowLight(child) {
      const layer = rowElement('span', 'mon-row-light');
      if (child) layer.dataset.child = '';
      layer.setAttribute('aria-hidden', 'true');
      const flare = rowElement('span', 'mon-row-flare'), bits = rowElement('span', 'mon-row-bits');
      flare.append(rowElement('span', 'mon-row-track'));
      layer.append(flare, bits, bits.cloneNode());
      // CSS 动画默认从每行各自的挂载时刻开始；统一归到文档时间原点，切换动态偏好后也重新对齐。
      function align() {
        for (const a of layer.getAnimations({ subtree: true })) {
          if (a.animationName?.startsWith('mon-row-') && (a.pending || a.startTime !== 0)) a.startTime = 0;
        }
      }
      layer.addEventListener('animationstart', event => {
        if (event.animationName === 'mon-row-trail' || event.animationName === 'mon-row-shortfall' ||
            (event.animationName === 'mon-row-pulse' && layer.closest('[data-mon-scrolling]'))) align();
      });
      queueMicrotask(() => { if (layer.isConnected && layer.dataset.tone !== 'green') align(); });
      return layer;
    }

    function reasonPanel(sessionId, data) {
      const { minimumSteps, minimumTurns, items } = data || {};
      const count = n => Number.isSafeInteger(n) && n >= 0;
      if (!count(minimumSteps) || !count(minimumTurns) || !Array.isArray(items)) return;
      const entries = items.filter(item => typeof item?.id === 'string' && item.id && count(item.steps) && count(item.turns) &&
        (item.steps < minimumSteps || item.turns < minimumTurns));
      if (!entries.length) return;
      // 宿主 ID 常有公共前缀。优先取末八位，尾部也相同则扩到足以辨认。
      const ids = [...new Set(entries.map(item => item.id))];
      let digits = 8;
      while (new Set(ids.map(id => id.slice(-digits))).size < ids.length) digits += 2;
      const tip = rowElement('div', 'mon-row-reasons');
      tip.id = 'mon-row-reasons';
      tip.tabIndex = -1;
      tip.setAttribute('role', 'tooltip');
      const head = rowElement('div', 'mon-reason-head');
      head.append(rowElement('b', '', `未达标 · ${entries.length}`), rowElement('span', '', '自身进度 / 合格线'));
      tip.append(head);
      function measure(n, limit, unit) {
        const value = rowElement('span', '', `${n}/${limit} ${unit}`);
        value.toggleAttribute('data-short', n < limit);
        value.append(rowElement('em', '', n < limit ? `差 ${limit - n} ${unit}` : '达标'));
        return value;
      }
      for (const { id, label, steps, turns } of entries) {
        const entry = rowElement('div', 'mon-row-reason'), name = rowElement('div', 'mon-reason-name');
        const title = id === sessionId ? '主会话' : (typeof label === 'string' && label.trim()) || '子代理';
        name.append(rowElement('bdi', '', title));
        if (id !== sessionId) name.append(rowElement('span', '', '#' + id.slice(-digits)));
        const stats = rowElement('div', 'mon-reason-stats');
        stats.append(measure(steps, minimumSteps, '步'), measure(turns, minimumTurns, '轮'));
        entry.append(name, stats);
        tip.append(entry);
      }
      return tip;
    }

    // 只在闪烁行上监听。悬停、键盘焦点与浮层共用一次读取；离开后不缓存会话明细。
    function mountRowReasons() {
      let active;
      function close() {
        if (!active) return;
        const view = active;
        active = undefined;
        clearTimeout(view.leave);
        clearTimeout(view.delay);
        view.events.abort();
        view.read?.abort();
        if (!view.tip) return;
        const described = view.anchor.getAttribute('aria-describedby')?.split(/\s+/) ?? [];
        const kept = described.filter(id => id && id !== view.tip.id);
        if (kept.length) view.anchor.setAttribute('aria-describedby', kept.join(' '));
        else view.anchor.removeAttribute('aria-describedby');
        view.tip.remove();
      }
      function place() {
        if (!active?.tip) return;
        const { item: { row, id }, tip } = active;
        const r = row.getBoundingClientRect(), w = document.documentElement.clientWidth, h = window.innerHeight;
        if (!r.width || !r.height || r.right <= 0 || r.bottom <= 0 || r.left >= w || r.top >= h) return close();
        const gap = 8, width = tip.offsetWidth;
        const right = r.right + width + gap * 2 <= w, left = r.left >= width + gap * 2;
        const x = right ? r.right + gap : left ? r.left - gap - width : Math.max(gap, Math.min(r.left, w - width - gap));
        let top = gap, bottom = h - gap;
        // 桌面版与新版标题卡的定位方式不同。按实际边界分配上下空间，保留标题、复制和跑马灯。
        function avoid(box) {
          if (box.right <= x || box.left >= x + width) return;
          if (box.top - top > bottom - box.bottom) bottom = Math.min(bottom, box.top - gap);
          else top = Math.max(top, box.bottom + gap);
        }
        avoid(r);
        let card = document.querySelector(`template[data-mon-hover="${id}"]`)?.parentElement;
        while (card && getComputedStyle(card).position !== 'fixed') card = card.parentElement;
        if (card) avoid(card.getBoundingClientRect());
        tip.style.maxHeight = Math.max(0, Math.min(440, bottom - top)) + 'px';
        tip.style.left = x + 'px';
        tip.style.top = Math.max(top, Math.min(r.top, bottom - tip.offsetHeight)) + 'px';
      }
      async function load(view) {
        view.delay = undefined;
        view.dirty = false;
        view.nextRead = performance.now() + 1000;
        const { row, id } = view.item;
        const controller = view.read = new AbortController(), { signal } = controller;
        const timeout = setTimeout(() => { if (active === view) close(); }, 12000);
        try {
          const response = await postJSON('api/auto-resume', { action: 'sidebarReasons', sessionId: id }, signal);
          const data = response.ok && await response.json();
          if (active !== view) return;
          const tip = reasonPanel(id, data);
          if (!tip || !row.isConnected || document.hidden) return close();
          if (!view.tip) {
            view.tip = tip;
            const description = view.anchor.getAttribute('aria-describedby');
            view.anchor.setAttribute('aria-describedby', description ? description + ' ' + tip.id : tip.id);
            tip.onpointerenter = () => clearTimeout(view.leave);
            tip.onpointerleave = event => { if (active === view && !row.contains(event.relatedTarget)) close(); };
            document.body.append(tip);
            place();
          } else if (view.tip.textContent !== tip.textContent) {
            view.tip.replaceChildren(...tip.childNodes);
            place();
          }
        } catch { if (active === view) close(); }
        finally {
          clearTimeout(timeout);
          view.read = undefined;
          if (active === view && view.dirty) schedule(view);
        }
      }
      // 列表的 seq 会随流式响应频繁变化。首次计时不重置，后续仅合并变化，不轮询。
      function schedule(view) {
        if (view.delay != null) return;
        if (view.read) { view.dirty = true; return; }
        const wait = view.nextRead ? Math.max(0, view.nextRead - performance.now()) : view.keyboard ? 70 : 180;
        view.delay = setTimeout(() => load(view), wait);
      }
      function open(item, keyboard) {
        if (document.hidden) return;
        if (active?.item === item) {
          clearTimeout(active.leave);
          return;
        }
        close();
        const events = new AbortController(), options = { capture: true, signal: events.signal };
        const anchor = keyboard ? document.activeElement : item.row;
        const view = active = { item, keyboard, anchor, events };
        const outside = event => { if (!view.tip?.contains(event.target)) close(); };
        for (const type of ['pointerdown', 'dragstart', 'scroll', 'visibilitychange']) document.addEventListener(type, outside, options);
        for (const type of ['blur', 'pagehide', 'resize']) window.addEventListener(type, close, { signal: events.signal });
        document.addEventListener('keydown', event => {
          if (['Escape', 'Enter', ' ', 'ContextMenu', 'F10'].includes(event.key)) close();
        }, options);
        document.addEventListener('focusin', event => { if (!item.row.contains(event.target)) outside(event); }, options);
        schedule(view);
      }
      function update(item) {
        const { row } = item;
        if (item.child || item.tone !== 'shortfall' || !row.isConnected) {
          if (active?.item === item) close();
          item.events?.abort();
          item.events = undefined;
          return;
        }
        if (item.events) {
          if (active?.item === item) schedule(active);
          return;
        }
        item.events = new AbortController();
        const options = { signal: item.events.signal };
        row.addEventListener('pointerenter', event => {
          if (!event.buttons && event.pointerType !== 'touch') open(item, false);
        }, options);
        row.addEventListener('pointerleave', event => {
          if (active?.item !== item || active.tip?.contains(event.relatedTarget)) return;
          // 仅允许指针越过行和浮层之间的窄缝；切行和未完成的请求立即撤掉。
          if (!active.tip || !event.relatedTarget || event.relatedTarget.closest(rowBoundary)) close();
          else active.leave = setTimeout(close, 120);
        }, options);
        row.addEventListener('focusin', event => { if (event.target.matches(':focus-visible')) open(item, true); }, options);
        row.addEventListener('focusout', () => { if (active?.item === item) close(); }, options);
        // 先停在行上，随后批量核验才点亮的情形。
        if (row.matches(':focus-visible') || row.querySelector(':focus-visible')) open(item, true);
        else if (row.matches(':hover')) open(item, false);
      }
      return { update, place, close };
    }

    function HoverMarker({ sessionId, hover }) {
      // 原生标题卡会在父级 layout effect 中按实测高度再次上移，子节点挂载时的位置还不是最终值。
      React.useLayoutEffect(() => {
        const frame = requestAnimationFrame(() => hover.place?.());
        return () => cancelAnimationFrame(frame);
      }, [sessionId, hover]);
      return h('template', { 'data-mon-hover': sessionId });
    }

    // 原生滚轮会直接写 scrollTop，单加 scroll-behavior 对它无效。只在列表上接收滚轮，
    // 用真实滚动位置驱动可见行、悬停卡及搜索分页，不移动行的 transform。
    function bindListScroll(root) {
      const area = root.matches('[data-sidebar-list-area]');
      const dropdown = root.matches('[role=tree][class*="_menuBody"]') && !!root.querySelector('template[data-mon-child]');
      const children = dropdown || root.matches('[data-session-panel-activities="subagents"]') || !!root.closest('[data-subagent-panel]');
      let outer; // 侧栏折叠时宿主会保留列表节点，只移除外层滚动标记。
      const list = root.matches('[data-session-panel-activities]') ? root.closest('[data-session-panel]') || root : root;
      const limit = node => Math.max(0, node.scrollHeight - node.clientHeight);
      const position = () => list.scrollTop + (outer ? outer.scrollTop : 0);
      const maximum = () => limit(list) + (outer ? limit(outer) : 0);
      let frame, move;
      function stop() {
        if (frame != null) cancelAnimationFrame(frame);
        frame = move = undefined;
      }
      function tick(now) {
        frame = undefined;
        const top = position();
        // 拖动滚动条、键盘定位、宿主切换会话等外部滚动优先。
        if (!root.isConnected || Math.abs(top - move.expected) > 1) return stop();
        // 连续输入时缩短子目录追赶时间，避免触控板每帧都重新起步、停手后还要等一整段动画。
        const duration = (motion.getSnapshot() ? 120 : 210) * (move.stream ? .45 : 1);
        const elapsed = now - move.last;
        move.progress += (children ? Math.max(4, elapsed) : Math.min(40, Math.max(0, elapsed))) / duration;
        move.last = now;
        const t = Math.min(1, move.progress);
        const next = move.to - (move.to - move.from) * (1 - t) ** 2;
        const delta = next - top;
        // 新壳下滚先收起导航再走列表，上滚先回到列表顶端再展开导航。
        // 外层未到底时宿主会把内层 overflow-y 设为 hidden，此时仍可分配剩余距离。
        const nav = !outer ? 0 : delta > 0 ? Math.min(delta, Math.max(0, limit(outer) - outer.scrollTop))
          : Math.min(0, list.scrollTop + delta);
        if (nav) outer.scrollBy({ top: nav, behavior: 'instant' });
        if (delta !== nav) list.scrollBy({ top: delta - nav, behavior: 'instant' });
        move.expected = next;
        if (t < 1) frame = requestAnimationFrame(tick);
        else move = undefined;
      }
      function wheel(event) {
        const { deltaMode, deltaX, deltaY, target } = event;
        if (event.defaultPrevented || !event.cancelable || !deltaY || Math.abs(deltaX) > Math.abs(deltaY) ||
            event.ctrlKey || event.metaKey || event.altKey || event.shiftKey) return;
        const nested = target.closest('input,textarea,select,[contenteditable=true],[role=textbox],[role=menu],[data-context-menu]');
        if (nested && root.contains(nested)) return;
        for (let n = target; n && n !== root; n = n.parentElement) {
          if (n.clientHeight && n.scrollHeight > n.clientHeight && /^(auto|scroll)$/.test(getComputedStyle(n).overflowY)) return;
        }
        if (area) outer = root.closest('[data-sidebar-scrollport]');
        const page = outer || list;
        const dy = deltaY * (deltaMode === 1 ? 16 : deltaMode === 2 ? page.clientHeight : 1);
        const top = position(), max = maximum();
        // 同向将新距离加到尚未抵达的终点；反向立即从眼前的位置出发，不先补完旧方向。
        const continuing = move && Math.abs(top - move.expected) <= 1 && Math.sign(dy) === Math.sign(move.to - move.from);
        const to = Math.max(0, Math.min(max, (continuing ? move.to : top) + dy));
        if (to === top) return stop();
        event.preventDefault();
        if (continuing && to === move.to) return;
        move = { from: top, to, expected: top, progress: 0, last: move?.last ?? performance.now(), stream: children && continuing };
        frame ??= requestAnimationFrame(tick);
      }
      // 桌面 0.2 的固定弹窗在 document 捕获任何 scroll 时都会重新设置坐标并重绘整棵树。
      // 仅树本身滚动时，锚点不可能随之移动。外层滚动、窗口缩放和 wheel 仍按原路径传递。
      let idle;
      function rest() { root.removeAttribute('data-mon-scrolling'); idle = undefined; }
      const track = children && onEvents([window, ['scroll'], event => {
        if (event.target !== list) return;
        if (dropdown) event.stopPropagation();
        if (idle == null) root.setAttribute('data-mon-scrolling', '');
        else clearTimeout(idle);
        idle = setTimeout(rest, 90);
      }, { capture: true, passive: true }]);
      const unbind = onEvents([root, ['wheel'], wheel, { passive: false }],
        [root, ['pointerdown', 'keydown', 'dragstart', 'touchstart'], stop, { capture: true, passive: true }]);
      return () => {
        stop(); unbind();
        if (track) track();
        if (idle != null) { clearTimeout(idle); rest(); }
      };
    }

    const listRoots = '[data-sidebar-list-area],[role=tree],[data-session-panel-activities="subagents"]';
    function sessionListRoot(node) {
      if (!node.matches('[role=tree]')) return node;
      if (node.closest('[data-sidebar-list-area]')) return; // 新壳交给外层列表容器。
      // 桌面旧版：分组/平铺列表自身滚动；搜索结果树与新版子代理目录由父层滚动。
      if (node.closest('[data-subagent-panel]') || node.matches('[class*="_listArea"] [class*="_searchTree"]')) return node.parentElement;
      if (node.matches('[class*="_menuBody"]') && node.querySelector('[role=treeitem][aria-level]')) return node;
      if (node.matches('[class*="_listArea"] [class*="_list"]') || node.querySelector(
        '[data-row-key^="session:"],[data-row-key^="workspace:"],template[data-mon-session],template[data-mon-child]')) return node;
    }

    // 原生导航被容器查询隐藏时，虚拟列表里还没有按钮。按稳定的槽和刻度容器识别，不依赖语言或 CSS 哈希。
    function mountTurnRails() {
      const selector = '[class$="_slot"] > nav[aria-label][class$="_frame"]';
      const parts = 'nav[aria-label],[data-width-handle],[data-chat-flow]:not([data-step-process-content])';
      const rails = new Map(), sizes = new Map();
      function clear(nav) {
        nav.removeAttribute('data-mon-turn-rail');
        for (const name of ['width', 'inset', 'preview']) nav.style.removeProperty(`--mon-rail-${name}`);
      }
      function measure({ slot, scroll, column, handle, side }) {
        const view = scroll.getBoundingClientRect(), text = column.getBoundingClientRect();
        if (!view.width || !text.width) return;
        // 按宿主原来的方向，从滚动区内沿向正文计距。DOMRect 含 CSS 缩放，clientWidth 已扣掉滚动条。
        const zoom = scroll.currentCSSZoom || 1, left = side === 'left';
        const edge = view.left + (scroll.clientLeft + (left ? 0 : scroll.clientWidth)) * zoom;
        const distance = x => (left ? x - edge : edge - x) / zoom;
        const anchor = distance(slot.getBoundingClientRect()[side]);
        let start = Math.max(0, anchor), end = distance(text[side]);
        const grip = handle?.getBoundingClientRect();
        if (grip?.width) {
          const outer = distance(grip[side]), inner = distance(left ? grip.right : grip.left);
          // 手柄刚出现时外沿可能只剩十几像素；此时改用手柄和正文之间的留白。
          if (outer - start >= 20) end = Math.min(end, outer);
          else if (inner > start && outer < end) start = inner;
        }
        const width = Math.min(28, Math.floor(end - start) - 4);
        if (width < 16) return;
        const offset = start + Math.min(12, end - start - width - 2);
        return { width, inset: offset - anchor, preview: Math.max(0, scroll.clientWidth - offset - width - 18) };
      }
      const resize = new ResizeObserver(entries => {
        let changed = false;
        for (const { target, contentRect } of entries) {
          if (sizes.get(target) === contentRect.width) continue; // 流式回复只增长高度。
          sizes.set(target, contentRect.width);
          changed = true;
        }
        if (!changed) return;
        const readings = Array.from(rails, ([nav, item]) => [nav, item.side, measure(item)]);
        for (const [nav, side, layout] of readings) {
          const mode = layout ? side : 'hidden';
          if (nav.dataset.monTurnRail !== mode) nav.dataset.monTurnRail = mode;
          if (layout) for (const [name, value] of Object.entries(layout)) setVar(nav, `--mon-rail-${name}`, `${value}px`);
        }
      });
      function sync() {
        const previous = new Set(rails.keys());
        resize.disconnect(); sizes.clear(); rails.clear();
        for (const nav of document.querySelectorAll(selector)) {
          const slot = nav.parentElement, scroll = slot.closest('[data-conversation-scroll]');
          const body = scroll?.closest('[data-conversation-content]');
          if (!body || !nav.querySelector(':scope > [class*="_scroller"] > [class$="_marks"]')) continue;
          const column = slot.parentElement.querySelector('[data-chat-flow]:not([data-step-process-content])');
          if (!column) continue;
          const side = body.hasAttribute('data-conversation-variant') ? 'left' : 'right';
          const handle = body.querySelector(`:scope > [data-width-handle="${side}"]`);
          previous.delete(nav);
          rails.set(nav, { slot, scroll, column, handle, side });
          for (const node of [slot, scroll, column, handle]) if (node) resize.observe(node);
        }
        for (const nav of previous) clear(nav);
      }
      const relevant = n => n.nodeType === 1 && (n.matches(parts) || (n.firstElementChild && n.querySelector(parts)));
      const contains = nodes => Array.prototype.some.call(nodes, relevant);
      sync();
      return {
        update(batch) {
          if (batch.some(m => m.type === 'childList' && (contains(m.addedNodes) || contains(m.removedNodes)))) sync();
        },
        close() { resize.disconnect(); for (const nav of rails.keys()) clear(nav); },
      };
    }

    function mountRowLights(signals, hover) {
      const turnRails = typeof ResizeObserver === 'function' ? mountTurnRails() : null;
      const keyed = '[role=treeitem][data-row-key^="session:"]', marker = 'template[data-mon-session]';
      const childMarker = 'template[data-mon-child]', activity = '[data-activity-row]';
      const targets = `${keyed},${marker},${childMarker},${activity},${listRoots}`;
      const rows = new Map(), reasons = mountRowReasons(), scrollers = new Map();
      // 仅在行或容器变化时批量读写。offsetTop 不受宿主重排过渡的 transform 影响。
      const joined = new Set(); // 只有主列表的相邻行共享亮边，目录及活动行各有独立的父节点。
      let fitFrame, groups = new Set();
      function fit() {
        fitFrame = undefined;
        const edges = new Map();
        for (const { row, layer } of joined) edges.set(row, { layer, top: 0, bottom: 0 });
        for (const [row, edge] of edges) {
          const prev = row.previousElementSibling, above = edges.get(prev);
          if (!above || prev.offsetParent !== row.offsetParent) continue;
          const gap = row.offsetTop - prev.offsetTop - prev.offsetHeight;
          if (gap < 0 || gap > 6) continue; // 不跨组、分隔带或重叠行。
          edge.top = Math.ceil((1 - gap) / 2);
          above.bottom = 1 - gap - edge.top;
        }
        for (const { layer, top, bottom } of edges.values()) {
          setVar(layer, '--mon-top', `${top}px`);
          setVar(layer, '--mon-bottom', `${bottom}px`);
        }
        reasons.place();
        reflectList();
      }
      function scheduleFit() { fitFrame ??= requestAnimationFrame(fit); }
      const resize = typeof ResizeObserver === 'function' && new ResizeObserver(scheduleFit);
      function paint(item) {
        const { row, tone } = item;
        if (!tone || (tone === 'green' && !glowStores.sidebar.getSnapshot())) {
          if (joined.delete(item)) scheduleFit();
          if (litRows.delete(item.layer)) reflectList();
          item.layer?.remove();
          item.layer = undefined;
          return;
        }
        const layer = item.layer ??= rowLight(item.child);
        litRows.add(layer);
        if (layer.dataset.tone !== tone) { layer.dataset.tone = tone; reflectList(); }
        if (layer.parentNode !== row) {
          row.append(layer);
          if (!item.child) { joined.add(item); scheduleFit(); }
        }
      }
      function hide(item) {
        item.off?.();
        item.off = item.tone = undefined;
        reasons.update(item);
        paint(item);
      }
      function show(item) {
        if (item.off) return;
        item.off = signals.watch(item.id, tone => {
          if (tone !== item.tone) { item.tone = tone; paint(item); }
          reasons.update(item);
        }, !item.child, item.child);
      }
      function intersect(entries) {
        for (const { target, isIntersecting } of entries) {
          const item = rows.get(target);
          if (item && (isIntersecting || item.off)) isIntersecting ? show(item) : hide(item);
        }
      }
      const visible = typeof IntersectionObserver === 'function' && new IntersectionObserver(intersect, { rootMargin: '80px 0px' });
      const childView = visible && new IntersectionObserver(intersect, { rootMargin: '80px 0px', scrollMargin: '64px 0px' });
      // IntersectionObserver 在首次绘制后才通知，不能等到那时才挂首屏灯。只在打开时读一批几何，
      // 目录按 DOM 顺序到屏底即止；活动面板用 CSS 排序，需分别看前组和沉底组。
      function firstLights(root) {
        const panel = root.matches('[data-session-panel-activities]');
        if (!panel && !root.querySelector(childMarker)) return;
        const clip = (panel && root.closest('[data-session-panel]') || root).getBoundingClientRect();
        if (!clip.width || !clip.height) return;
        const pad = childView.scrollMargin ? 64 : 0;
        const top = Math.max(-80, clip.top - pad), bottom = Math.min(innerHeight + 80, clip.bottom + pad);
        const first = [], past = new Set();
        for (const row of root.querySelectorAll(panel ? activity : '[role=treeitem][aria-level]')) {
          const item = rows.get(row);
          if (!item?.child) continue;
          const group = panel && row.matches('[data-activity-status=done][data-mon-qualified]');
          if (past.has(group)) continue;
          const rect = row.getBoundingClientRect();
          if (rect.top > bottom) {
            if (!panel || past.size) break;
            past.add(group);
          } else if (rect.height && rect.bottom >= top) first.push(item);
        }
        for (const item of first) show(item);
        signals.stageOrder(first);
      }
      function sync() {
        const found = new Map(), children = new Set(), lists = new Set(), panel = new Set();
        // 新壳空白行没有操作插槽；旧壳没有行键时由常驻的零尺寸标记确认所属行。
        for (const node of document.querySelectorAll(targets)) {
          if (node.matches(listRoots)) {
            const root = sessionListRoot(node);
            if (root) lists.add(root);
          } else if (node.matches(keyed)) found.set(node, node.dataset.rowKey.slice(8));
          else if (node.matches(childMarker)) {
            const row = node.closest('[role=treeitem][aria-level]');
            if (row) { found.set(row, node.dataset.monChild); children.add(row); }
          } else if (node.matches(activity)) {
            if (!node.closest('[data-session-panel-activities="subagents"]')) continue;
            found.set(node, node.dataset.activityRow);
            children.add(node);
            panel.add(node);
          } else {
            const row = node.closest('[role=treeitem], [data-row-key], [data-session-id]');
            if (row && !row.hasAttribute('data-row-key')) found.set(row, node.dataset.monSession);
          }
        }
        signals.orderPanel(panel);
        for (const [root, dispose] of scrollers) if (!lists.has(root)) {
          dispose();
          scrollers.delete(root);
        }
        for (const root of lists) if (!scrollers.has(root)) scrollers.set(root, bindListScroll(root));
        const opened = new Set();
        for (const [row, item] of rows) {
          if (found.get(row) === item.id && children.has(row) === item.child) {
            // 宿主可保留行和键、只替换内容；原订阅同色时不会再次通知。
            if (item.layer && item.layer.parentNode !== row) paint(item);
            continue;
          }
          (item.child ? childView : visible)?.unobserve?.(row);
          hide(item);
          rows.delete(row);
        }
        if (resize) {
          const next = new Set();
          for (const row of found.keys()) if (!children.has(row) && row.parentElement) next.add(row.parentElement);
          for (const group of groups) if (!next.has(group)) resize.unobserve(group);
          for (const group of next) if (!groups.has(group)) resize.observe(group);
          groups = next;
        }
        if (joined.size) scheduleFit();
        for (const [row, id] of found) {
          if (!id || rows.has(row)) continue;
          const item = { row, id, child: children.has(row) };
          rows.set(row, item);
          if (!visible) show(item);
          else if (item.child) {
            childView.observe(row);
            const tree = row.closest('[role=tree],[data-session-panel-activities]');
            if (tree) opened.add(tree);
          } else visible.observe(row);
        }
        for (const tree of opened) {
          const root = sessionListRoot(tree);
          if (root) firstLights(root);
        }
      }
      // 目录沉底、侧栏置顶常在同一个父节点里搬动一批旧行。它们的灯、订阅、滚轮宿主都没变。
      // 跨组搬动在旧父节点的 removedNodes 中会不匹配，仍由 sync 重新确认全部归属。
      function changedRow(n) {
        if (n.nodeType !== 1 || n.matches('.mon-light-map,.mon-row-light')) return false;
        if (rows.has(n) && n.parentElement === this) {
          if (joined.size) scheduleFit();
          return false;
        }
        return n.matches(targets) || (n.firstElementChild && n.querySelector(targets));
      }
      const observer = new MutationObserver(batch => {
        turnRails?.update(batch);
        for (const { target, type, attributeName, addedNodes, removedNodes } of batch) {
          const item = rows.get(target);
          if (type === 'attributes') {
            // 带键主行的插槽标记不参与 ID 判定；复用时保留分组，只重查这行新位置是否可见。
            if (attributeName === 'data-mon-session' && target.closest('[role=treeitem], [data-row-key], [data-session-id]')?.hasAttribute('data-row-key')) continue;
            if (attributeName !== 'data-row-key' || !item || item.child || !target.matches(keyed)) return sync();
            const id = target.dataset.rowKey.slice(8);
            if (!id) return sync();
            if (item.id === id) continue;
            visible?.unobserve?.(target);
            hide(item);
            item.id = id;
            if (visible) visible.observe(target);
            else show(item);
          } else {
            if (Array.prototype.some.call(addedNodes, changedRow, target) || Array.prototype.some.call(removedNodes, changedRow, target)) return sync();
            // 宿主保留行、重绘内容时直接补回原灯层，不必遍历不相干的目录和聊天正文。
            if (item?.layer && item.layer.parentNode !== target) paint(item);
          }
        }
      });
      const stop = glowStores.sidebar.subscribe(() => { for (const item of rows.values()) if (item.tone === 'green') paint(item); });
      observer.observe(document.body, { subtree: true, childList: true, attributes: true, attributeFilter: ['data-row-key', 'data-mon-session', 'data-mon-child', 'data-activity-row'] });
      hover.place = reasons.place;
      sync();
      return () => {
        hover.place = undefined;
        reasons.close();
        observer.disconnect();
        turnRails?.close();
        for (const dispose of scrollers.values()) dispose();
        scrollers.clear();
        signals.orderPanel(new Set());
        visible?.disconnect?.();
        childView?.disconnect?.();
        if (resize) resize.disconnect();
        stop();
        for (const item of rows.values()) hide(item);
        rows.clear();
        if (fitFrame != null) cancelAnimationFrame(fitFrame);
      };
    }

    function mountChildWave(host) {
      const frame = rowElement('div', 'mon-child-wave');
      frame.setAttribute('aria-hidden', 'true');
      const svg = (tag, attrs) => {
        const el = document.createElementNS('http://www.w3.org/2000/svg', tag);
        for (const [name, value] of Object.entries(attrs)) el.setAttribute(name, value);
        return el;
      };
      const canvas = svg('svg', { 'fill-rule': 'evenodd' });
      frame.append(canvas);
      host.append(frame);
      const layers = [[210, 8, 4.8, 3.4], [135, 5, 2.6, 2.7]];
      function syncSpeed() {
        const slow = motion.getSnapshot() ? 2 : 1;
        canvas.querySelectorAll('animate').forEach((node, i) => node.setAttribute('dur', `${layers[i][3] * slow}s`));
      }
      function draw() {
        const w = frame.clientWidth, h = frame.clientHeight;
        if (w < 48 || h < 48) return;
        const guide = svg('rect', { width: w, height: h, rx: host === document.body ? 22 : 13, visibility: 'hidden' });
        canvas.replaceChildren(guide);
        const length = guide.getTotalLength(), count = Math.ceil(length / 7);
        if (!count) return;
        const points = Array.from({ length: count }, (_, i) => guide.getPointAtLength(length * i / count));
        for (const [spacing, depth, amplitude] of layers) {
          const waves = Math.max(2, Math.round(length / spacing));
          const frames = Array(9).fill(`M-5 -5H${w + 5}V${h + 5}H-5Z`);
          for (let i = 0; i < count; i++) {
            const a = points.at(i - 1), b = points[(i + 1) % count];
            const dx = b.x - a.x, dy = b.y - a.y, norm = Math.hypot(dx, dy);
            for (let n = 0; n < frames.length; n++) {
              const offset = (depth + amplitude * Math.sin(2 * Math.PI * (i * waves / count - n / 8))) / norm;
              const x = points[i].x - dy * offset, y = points[i].y + dx * offset;
              frames[n] += `${i ? 'L' : 'M'}${x.toFixed(1)} ${y.toFixed(1)}`;
            }
          }
          const path = svg('path', { d: frames[0] + 'Z' });
          path.append(svg('animate', { attributeName: 'd', values: frames.join('Z;') + 'Z', repeatCount: 'indefinite' }));
          canvas.append(path);
        }
        guide.remove();
        syncSpeed();
      }
      const stop = motion.subscribe(syncSpeed);
      const resize = new ResizeObserver(draw);
      resize.observe(frame);
      refreshReflections();
      return () => { stop(); resize.disconnect(); frame.remove(); refreshReflections(); };
    }
    function useChildIdentity({ sessionId, useSession, useSessions }) {
      const child = useSession(s => s.removed ? false : s.subagent || s.origin === 'subagent' ? true : undefined);
      const listed = useSessions(s => s.byId[sessionId]?.origin === 'subagent');
      return child ?? listed;
    }
    function ChildWindow(props) {
      const child = useChildIdentity(props);
      const visible = props.usePanelInfo(s => s.activePanelId === null);
      const show = visible && child;
      React.useLayoutEffect(() => show ? mountChildWave(document.body) : undefined, [show]);
      return null;
    }
    function sideChildReading(Conversation, props) {
      const marker = React.useRef(null);
      const child = useChildIdentity(props);
      React.useLayoutEffect(() => {
        const host = marker.current?.closest('[data-sidebar-chat]');
        if (host && child) return mountChildWave(host);
      }, [child]);
      return h(React.Fragment, null, h('template', { ref: marker }), h(Conversation, props));
    }

    // 只装饰宿主已有的插槽单元，保留原来的布局、翻译、弹窗、点击和快捷键。
    function decorateSlot(slots, name, id, locale, render) {
      if (!slots.entries || !slots.subscribe) return;
      slots.inject(name, () => {
        let original, remove;
        function sync() {
          const base = slots.entries(name).find(e => e.options.id === id && e.locale === locale && !e.options.priority);
          if (base === original) return;
          original = base;
          remove?.();
          remove = base && slots.register({ ...base.options, name, priority: -1, locale, inject: base.inject },
            props => render(base.component, props));
        }
        sync();
        const unsubscribe = slots.subscribe(name, sync);
        return () => { unsubscribe(); remove?.(); };
      });
    }

    const noSegments = () => () => {};
    function activityReading(Pill, props, modules, signals) {
      const activity = props.useProjection('monActivity');
      const segmented = React.useSyncExternalStore(modules.subscribe, () => usesSegments(modules));
      const current = React.useSyncExternalStore(segmented && activity?.segmentSteps === undefined ? signals.subscribeSegments : noSegments,
        () => segmented ? signals.segment(props.sessionId, activity) : activity?.turnSteps);
      function useProjection(key, ...args) {
        const projected = props.useProjection(key, ...args);
        if (!activity || !projected || key !== 'sessionStats') return projected;
        return { ...projected, decodeMs: activity.decodeMs, decodeTokens: activity.decodeTokens };
      }
      function t(key, params) {
        if (key === 'stats.counts' && Number.isSafeInteger(current)) params = { ...params, steps: `${params.steps}(${current})` };
        return props.t(key, params);
      }
      return h(Pill, { ...props, useProjection, t });
    }

    const belowLimit = (count, limit) => Number.isSafeInteger(count) && count >= 0 && count < limit;
    function childTurns(activity, values, fallback) {
      // 旧投影只有明确无继承时才可以采用宿主累计轮数；未知不当作 0 轮报警。
      return activity.ownTurns ?? (activity.floor === 0 ? (values?.sessionStats ?? fallback?.sessionStats)?.turns : undefined);
    }
    // 排序看自身累计双门槛，而非本段步数、是否有绿框或主会话的模型。
    function finishedChild(state, id, minimum, turns, running) {
      const child = state?.byId?.[id], projection = state?.projectionsBySession?.[id];
      if (child?.origin !== 'subagent' || child.removed || (running ?? child.running) ||
          child.formatStatus === 'migration-required' || projection?.state === 'migration-required' ||
          projection?.error || projection?.state === 'error') return false;
      const fallback = child.projectionValues, values = projection?.values ?? fallback;
      if (!values) return false;
      const saved = qualifications.get(values);
      if (saved && saved.fallback === fallback && saved.minimum === minimum && saved.turns === turns) return saved.done;
      const done = qualified(values, fallback, minimum, turns);
      qualifications.set(values, { fallback, minimum, turns, done });
      return done;
    }
    const qualifications = new WeakMap();
    function qualified(values, fallback, minimum, turns) {
      const field = key => values?.[key] ?? fallback?.[key];
      const timing = field('subagentTiming'), inbox = field('inbox'), goal = field('goal');
      if (timing?.lastTurnCompleted !== true || timing.active || inbox?.['next-step']?.length || inbox?.['next-turn']?.length ||
          (goal?.goal ?? goal?.current)?.phase === 'active') return false;
      const activity = field('monActivity');
      if (!Number.isSafeInteger(activity?.ownSteps) || activity.ownSteps < minimum) return false;
      // 排序时，旧投影的自身步数足以证明至少一轮。
      const count = childTurns(activity, values, fallback) ?? 1;
      return Number.isSafeInteger(count) && count >= turns;
    }

    // 旧版目录没有行插槽。仅在目录自己的投影副本里为标题附一个零尺寸标记；
    // 同名、重排、折叠和多层目录均按 entry.id 绑定，字符串化的无障碍名称仍为原文。
    const catalogViews = new WeakMap(), childLabels = new WeakMap();
    function taggedEntry(entry, summaries) {
      // 新壳无描述时先展示会话标题，代理名在主标题或副标题中始终出现。
      const name = !!summaries && !entry.label && entry.mode === 'continuable';
      const text = name ? entry.name ?? entry.id : summaries
        ? entry.label || summaries[entry.id]?.title || entry.id : entry.label ?? entry.id;
      const cached = childLabels.get(entry);
      if (cached?.name === name && cached.text === text) return cached.tagged;
      const label = [text, h('template', { key: entry.id, 'data-mon-child': entry.id })];
      label.toString = () => text;
      const tagged = { ...entry, [name ? 'name' : 'label']: label };
      childLabels.set(entry, { name, text, tagged });
      return tagged;
    }
    function taggedCatalog(state, modern, statuses, minimum, turns, batch) {
      const { projectionsBySession: source, byId } = state;
      if (!source) return source;
      const cached = catalogViews.get(source);
      if (cached && cached.byId === byId && cached.modern === modern && cached.statuses === statuses &&
          cached.minimum === minimum && cached.turns === turns && cached.batch === batch) return cached.view;
      const summaries = modern && byId, previous = cached?.view ?? source;
      let view = previous;
      for (const id of directories(source).catalogs) {
        const snapshot = source[id], front = [], bottom = [];
        for (const entry of snapshot.values.subagentCatalog) {
          if (entry.mode === 'external') { front.push(entry); continue; }
          const done = !batch?.has(entry.id) && finishedChild(state, entry.id, minimum, turns, statuses?.get(entry.id)?.running);
          (done ? bottom : front).push(taggedEntry(entry, summaries));
        }
        const old = previous[id].values.subagentCatalog;
        if (front.every((item, i) => item === old[i]) && bottom.every((item, i) => item === old[front.length + i])) continue;
        const subagentCatalog = bottom.length ? front.concat(bottom) : front;
        if (view === previous) view = { ...previous };
        view[id] = { ...snapshot, values: { ...snapshot.values, subagentCatalog } };
      }
      catalogViews.set(source, { view, byId, modern, statuses, minimum, turns, batch });
      return view;
    }
    function catalogReading(Catalog, props, modules, signals) {
      const batch = React.useSyncExternalStore(signals.subscribeOrder, signals.orderBatch);
      const statuses = props.useSessionStatus(s => s);
      const minimumSteps = React.useSyncExternalStore(modules.subscribe, () => modules.getSnapshot().minimumSteps) ?? defaultSteps;
      const minimumTurns = React.useSyncExternalStore(modules.subscribe, () => modules.getSnapshot().minimumTurns) ?? 1;
      const useSessions = (select, ...args) => props.useSessions(state => {
        const result = select(state);
        return result === state.projectionsBySession
          ? taggedCatalog(state, !!props.prepareCatalog, statuses, minimumSteps, minimumTurns, batch) : result;
      }, ...args);
      return h(Catalog, { ...props, useSessions });
    }
    // 独立版只同步会影响统计和显示的全局设置。保存后立即通知本窗口，其他窗口从状态响应跟进。
    const visualListeners = new Set();
    let visualState = { minimumSteps: 16, minimumTurns: 1, automation: { mode: 'resume' } };
    const visualStore = {
      getSnapshot: () => visualState,
      subscribe(fn) { visualListeners.add(fn); return () => visualListeners.delete(fn); },
    };
    function syncVisuals(data) {
      const item = data.settings ?? data;
      if (!positive(item.minimumSteps) || !positive(item.minimumTurns)) return;
      const mode = (data.settings ? item.enabled : item.active) === false ? 'off' : 'resume';
      const { minimumSteps, minimumTurns } = item;
      const sameLimits = visualState.minimumSteps === minimumSteps && visualState.minimumTurns === minimumTurns;
      if (!data.settings && sameLimits && visualState.automation.mode === mode) return;
      const setup = data.settings && typeof data.needsSetup === 'boolean' ? {
        needsSetup: data.needsSetup, resumeAvailable: data.available,
      } : {};
      const automation = data.settings ? { mode, tokenLimit: item.tokenLimit, stepLimit: item.stepLimit, provider: item.provider, model: item.model }
        : { ...visualState.automation, mode };
      if (sameLimits && Object.keys(automation).every(k => automation[k] === visualState.automation[k]) &&
        Object.keys(setup).every(k => setup[k] === visualState[k])) return;
      visualState = { ...visualState, minimumSteps, minimumTurns, automation, ...setup };
      for (const fn of visualListeners) fn();
    }
    const prefStyle = `
      .ar-settings .ar-display label { display:flex; flex-direction:row; align-items:center; justify-content:space-between; gap:16px; margin:12px 0; }
      .ar-settings .ar-display small { font-weight:400; }
      .ar-settings .ar-display .mon-toggle { appearance:none; flex:none; display:grid; align-items:center; width:38px; height:22px; margin:0; padding:2px; border:1px solid transparent; background:#788383; border-radius:18px; cursor:pointer; }
      .ar-settings .ar-display .mon-toggle::before { content:''; border-radius:50%; width:16px; height:16px; background:white; }
      .ar-settings .ar-display .mon-toggle:checked { background:var(--ar-green); }
      .ar-settings .ar-display .mon-toggle:checked::before { justify-self:end; }
      @media(forced-colors:active) { .ar-settings .ar-display .mon-toggle { appearance:auto; } }
    `;
    function VisualPreferences({ minimum }) {
      function option(label, hint, store, active) {
        return h('label', null, h('span', null, label, h('small', null, hint)),
          h('input', { type:'checkbox', role:'switch', 'aria-label':label, className:'mon-toggle', checked:active, onChange:store.change }));
      }
      const start = (positive(minimum) ? minimum : defaultSteps) + 1;
      return h('div', { className:'ar-block ar-display' }, h('style', null, prefStyle),
        h('h4', null, '本机显示'),
        option('显示续接绿框', `本会话开启续接时，从本段第 ${start} 步起显示窗口绿框。`, glowStores.resume, useDisplayPreference(glowStores.resume)),
        option('显示侧栏绿框', `从第 ${start} 步起可显示常亮绿框。关闭只隐藏常规绿框。子代理自身累计步数或轮数不足时，仍显示红框。`, glowStores.sidebar, useDisplayPreference(glowStores.sidebar)),
        h(MotionSettings));
    }
    let visualContext;
    function useResumeEffects(group, status, sessionId) {
      const { panel, list, signals } = visualContext;
      const current = React.useSyncExternalStore(visualStore.subscribe, visualStore.getSnapshot);
      const inView = React.useSyncExternalStore(panel?.subscribe ?? noopSubscribe, () => panel?.read()?.activePanelId == null);
      const green = useDisplayPreference(glowStores.resume);
      const segment = React.useSyncExternalStore(list?.subscribe ?? noopSubscribe, () => {
        const data = activityOf(list?.read(), sessionId);
        return status?.active === false ? data?.ownSteps : data?.segmentSteps;
      });
      const own = React.useSyncExternalStore(list?.subscribe ?? noopSubscribe,
        () => activityOf(list?.read(), sessionId)?.ownSteps);
      const progress = status?.progress;
      useEffect(() => { if (segment == null) signals.remember(sessionId, progress); }, [sessionId, signals, progress, segment]);
      // 列表事件与请求可交错到达。同累计步数时，成功落地的新段进度更小。
      const newer = Number.isSafeInteger(segment) && (!Number.isSafeInteger(progress?.totalSteps) || own > progress.totalSteps ||
        (own === progress.totalSteps && segment < progress.steps));
      const shown = newer && progress && status.active ? { ...progress, steps:segment, totalSteps:own } : progress;
      const count = status?.active === false ? Math.max(own ?? -1, progress?.totalSteps ?? -1) : shown?.steps ?? segment;
      const early = earlyCount(count, current.minimumSteps) && !!(status?.lightModel ?? status?.eligible);
      const show = !!(inView && (early || green && status?.eligible && status.active && status.enabled));
      useEffect(() => show ? lightFrame(early) : undefined, [show, early]);
      useEffect(() => {
        if (!group || !inView || !status) return;
        const stop = watchReflections(group);
        group.addEventListener('animationstart', onButtonAnimation);
        return () => { group.removeEventListener('animationstart', onButtonAnimation); stop(); };
      }, [group, inView, !!status]);
      return shown;
    }
    function GlassSeat() {
      const ref = useRef(null);
      useEffect(() => watchReflections(ref.current), []);
      return h('template', { ref });
    }
    function installVisuals(ctx) {
      const modules = visualStore, signals = sessionLights(ctx.sessions, modules);
      const binding = store => store && { read:store.getSnapshot.bind(store), subscribe:store.subscribe?.bind(store) };
      visualContext = { signals, list:binding(ctx.sessions?.list), panel:binding(ctx.layout?.panelInfo) };
      const stopMotion = mountMotion(), hover = {}, stopMenus = installChildMenus(ctx, modules);
      const slots = ctx.slots, actions = 'conversation.session.header.actions';
      const frame = (name, id, component) => slots.inject(name, () => slots.register({ name, id, inject: () => ({ hover }) }, component));
      const catalogView = (Catalog, props) => catalogReading(Catalog, props, modules, signals);
      decorateSlot(slots, actions, 'subagent-catalog', 'subagent', catalogView);
      decorateSlot(slots, 'conversation.session.header.lineage', undefined, 'subagent', catalogView);
      decorateSlot(slots, 'sidebar.chat.conversation', undefined, undefined, sideChildReading);
      frame(actions, 'mon-child-frame', ChildWindow);
      decorateSlot(slots, dock, 'activity', 'chat', (Pill, props) => h(React.Fragment, null,
        activityReading(Pill, props, modules, signals), h(GlassSeat)));
      frame('sidebar.session.row.hover', 'mon-row-hover', HoverMarker);
      frame('sidebar.workspaces.session.row.action', 'mon-row', ({ sessionId }) => h('template', { 'data-mon-session':sessionId }));
      let stopRows;
      frame('shell.overlay', 'mon-lights', function Overlay() {
        React.useLayoutEffect(() => {
          // 旧壳与新壳可能重叠挂载；同一文档只保留一套行灯、导航和滚轮监听。
          stopRows?.();
          const stop = stopRows = mountRowLights(signals, hover);
          return () => { if (stopRows === stop) { stop(); stopRows = undefined; } };
        }, []);
        return h(React.Fragment, null, h('style', null, windowStyle + rowStyle + style),
          h(FirstSetup, { store: modules, path: '「设置 → 自动续接」', load: loadChoices, finish: finishSetup }));
      });
      let controller, setupChannel;
      async function loadChoices(signal) {
        return (await api({ action: 'read' }, signal)).choices;
      }
      async function finishSetup(values) {
        const data = await api(values ? { action: 'save', settings: { ...values, enabled: true } } : { action: 'dismissSetup' });
        if (data.needsSetup !== false) throw new Error('设置尚未保存，请重试。');
        setupChannel?.postMessage('refresh');
        for (const update of refreshDocks) update();
      }
      function refresh() {
        if (document.hidden) return;
        controller?.abort();
        controller = new AbortController();
        return api({ action:'status' }, controller.signal).catch(() => {});
      }
      modules.refresh = refresh;
      try {
        setupChannel = new window.BroadcastChannel('@local/dsh-auto-resume:settings');
        setupChannel.onmessage = refresh;
      } catch { /* 聚焦时仍会读取已保存设置。 */ }
      refresh();
      const unbind = onReturn(refresh);
      ctx.effect?.(() => () => {
        setupChannel?.close(); controller?.abort(); unbind();
        stopMenus(); stopRows?.(); signals.close(); disposeGlow(); stopMotion();
        visualListeners.clear();
      });
    }

    const refreshDocks = new Set()
    const key = row => JSON.stringify([row.provider, row.model])
    const positive = n => Number.isSafeInteger(n) && n > 0

    async function api(body, signal) {
      const response = await postJSON('api/auto-resume', body, signal)
      const data = await response.json().catch(() => null)
      if (!response.ok || !data || data.error) throw new Error(data?.error || `续接服务异常（HTTP ${response.status}）`)
      if (body.sessionId != null && data.sessionId !== body.sessionId) throw new Error('续接服务返回了其他会话的状态')
      if (!signal?.aborted) syncVisuals(data)
      return data
    }

    const css = `
      .ar-settings { --ar-edge:var(--dsw-alias-border-l3,#87938f4a); --ar-muted:var(--dsw-alias-label-secondary,color-mix(in srgb,currentColor 70%,transparent));
        --ar-green:#08795a; color:inherit; font:inherit; line-height:1.55; max-width:720px; min-width:0; container-type:inline-size; }
      .ar-settings :is(header,footer,.ar-heading) { display:flex; align-items:center; gap:12px; justify-content:space-between; }
      .ar-settings :is(h3,h4,p) { margin:0; }
      .ar-settings h3 { font-size:16px; }
      .ar-settings h4,.ar-settings label { font-size:13px; font-weight:600; }
      .ar-settings p,.ar-settings small { display:block; font-size:12px; color:var(--ar-muted); margin-top:6px; overflow-wrap:anywhere; }
      .ar-settings :is(button,input[type=number],select) { box-sizing:border-box; color:inherit; background:transparent; border:1px solid var(--ar-edge);
        border-radius:8px; font:inherit; font-size:13px; font-weight:400; line-height:1.5; padding:7px 11px; }
      .ar-settings :is(input[type=number],select) { width:100%; min-width:0; display:block; margin-top:7px; font-weight:400; font-variant-numeric:tabular-nums; }
      .ar-settings select { text-overflow:ellipsis; }
      .ar-settings option { color:CanvasText; background:Canvas; }
      .ar-settings :is(button,select) { cursor:pointer; }
      .ar-settings button:not(:disabled):hover { background-color:#85988f20; }
      .ar-settings .ar-switch { position:relative; flex:none; width:38px; height:22px; padding:0; border-radius:20px; background:#788383; border:none; }
      .ar-settings .ar-switch::after { content:''; position:absolute; inset:3px auto auto 3px; width:16px; height:16px; border-radius:50%; background:white; }
      .ar-settings .ar-switch[aria-checked=true]::after { left:19px; }
      .ar-settings :is(.ar-switch[aria-checked=true],.ar-save) { color:white; border-color:transparent; background:var(--ar-green); }
      .ar-settings button.ar-save:not(:disabled):hover,.ar-settings .ar-switch[aria-checked=true]:not(:disabled):hover { background:#06674d; }
      .ar-settings .ar-switch[aria-checked=false]:not(:disabled):hover { background:#657371; }
      .ar-settings .ar-block { display:block; margin-top:19px; padding-top:16px; border-top:1px solid var(--ar-edge); }
      .ar-settings .ar-limits { display:grid; grid-template-columns:minmax(0,1fr) auto minmax(0,1fr); gap:12px; align-items:end; margin-top:12px; }
      .ar-settings .ar-limits span { font-size:12px; padding-bottom:7px; color:var(--ar-muted); }
      .ar-settings aside { margin:18px 0; background:#10b97810; border-radius:10px; padding:12px 14px; }
      .ar-settings footer { justify-content:flex-end; flex-wrap:wrap; }
      .ar-settings footer span { font-size:12px; margin-right:auto; }
      .ar-settings [role=alert] { color:var(--dsw-alias-state-error-primary,#cd5439); overflow-wrap:anywhere; }
      .ar-settings [aria-invalid=true] { border-color:#cd5439; }
      .ar-settings :disabled { opacity:.56; cursor:default; }
      .ar-settings :focus-visible,.ar-dock:focus-visible { outline:2px solid var(--dsw-alias-brand-primary,#0ba27d); outline-offset:2px; }
      @container (width < 370px) {
        .ar-settings .ar-limits { grid-template-columns:1fr; gap:5px; }
        .ar-settings .ar-limits span { padding:0; }
        .ar-settings footer span { flex-basis:100%; }
      }
      .ar-dock small { margin-inline-start:6px; font:500 11px/1.3 system-ui,sans-serif; font-variant-numeric:tabular-nums; }
      .ar-resume-line { display:flex; gap:10px; align-items:center; width:100%; padding:8px 0; box-sizing:border-box; user-select:none;
        color:color-mix(in srgb,#10b978 58%,var(--dsw-alias-label-primary,CanvasText)); }
      .ar-resume-line::before,.ar-resume-line::after { content:''; flex:1; height:1px; background:linear-gradient(to right,transparent,#10b97869 45%,#10b978); }
      .ar-resume-line::after { transform:scaleX(-1); }
      .ar-resume-line span { font:600 12px/20px system-ui,sans-serif; font-variant-numeric:tabular-nums; letter-spacing:2px; white-space:nowrap;
        padding:0 10px 0 12px; border-radius:99px; border:1px solid #10b97859; background:#10b97812; }
      @media (forced-colors:active) {
        .ar-settings .ar-switch { border:1px solid ButtonText; }
        .ar-settings .ar-switch::after { background:ButtonText; top:2px; }
        .ar-dock[aria-pressed=true] { border:2px solid Highlight; }
        .ar-resume-line::before,.ar-resume-line::after { border-top:1px solid CanvasText; }
      }`
    const sheet = () => h('style', { href: 'dsh-auto-resume', precedence: 'dsh-auto-resume' }, css)

    function Recent({ last }) {
      const phases = { running: '正在生成摘要', done: '已续接', cancelled: '已取消', empty: '没有可压缩的记录', error: '未完成' }
      const details = last && [last.time != null && new Date(last.time).toLocaleString(),
        last.tokens != null && `${last.tokens.toLocaleString()} tokens`, last.steps != null && `本段 ${last.steps} 步`,
        last.totalSteps != null && `累计 ${last.turns} 轮 ${last.totalSteps} 步`].filter(Boolean).join(' · ')
      return h('aside', null, h('h4', null, '最近结果'),
        h('p', { role: last?.phase === 'error' ? 'alert' : 'status' }, last ? phases[last.phase] : '暂无续接记录',
          last?.error && `：${last.error}`), details && h('small', null, details))
    }

    function Settings() {
      const [data, setData] = useState(null), [draft, setDraft] = useState(null)
      const [busy, setBusy] = useState(false), [error, setError] = useState(''), [note, setNote] = useState('')
      const pending = useRef(null)
      async function submit(action) {
        const controller = pending.current = new AbortController()
        const toggle = action === 'setBlockNested63'
        setBusy(true); setError(''); if (!toggle) setNote('')
        try {
          const body = toggle ? { action, blockNested63: data.settings.blockNested63 === false }
            : action === 'save' ? { action, settings: draft } : { action }
          const result = await api(body, controller.signal)
          if (controller.signal.aborted) return
          if (toggle) {
            setData(current => ({ ...current, ...result }))
            return
          }
          // 派发开关单独即时保存，续接草稿不带它，避免覆盖其他窗口的新选择。
          const { blockNested63, ...fields } = result.settings
          setData(result); setDraft(fields)
          if (action === 'save') {
            setNote('已保存，下一步生效')
            for (const refresh of refreshDocks) refresh()
          }
        } catch (e) { if (!controller.signal.aborted) setError(e.message) }
        finally { if (!controller.signal.aborted) { pending.current = null; setBusy(false) } }
      }
      useEffect(() => {
        submit('read')
        return () => pending.current?.abort()
      }, [])
      // 摘要、历史补计或自动更新进行中时仅刷新状态，不覆盖正在编辑的模型和阈值。
      useEffect(() => {
        const updating = ['pending', 'checking', 'downloading'].includes(data?.updateStatus?.phase)
        if (busy || (!updating && data?.last?.phase !== 'running' && data?.compressionCounting !== true)) return
        const controller = new AbortController()
        const timer = setTimeout(async () => {
          try {
            const { last, available, updateStatus, compressionCount, compressionCounting } = await api({ action: 'status' }, controller.signal)
            if (!controller.signal.aborted && !pending.current) {
              setData(current => ({ ...current, last, available, updateStatus, compressionCount, compressionCounting }))
            }
          } catch (e) { if (!controller.signal.aborted) setError(e.message) }
        }, 2500)
        return () => { clearTimeout(timer); controller.abort() }
      }, [busy, data])
      const refresh = h('button', { type: 'button', disabled: busy, onClick: () => submit('read') }, '刷新')
      if (!draft) return h('div', { className: 'ar-settings' }, sheet(),
        h('p', { role: error ? 'alert' : 'status' }, error || '正在读取自动续接设置…'), error && refresh)
      const update = patch => { setDraft({ ...draft, ...patch }); setNote('尚未保存'); setError('') }
      const number = (name, label) => h('label', null, label, h('input', {
        type: 'number', required: true, step: 1, min: 1, disabled: busy, value: draft[name], 'aria-invalid': !positive(draft[name]),
        onChange: e => update({ [name]: e.target.value === '' ? '' : Number(e.target.value) }),
      }))
      const selected = data.choices.some(row => key(row) === key(draft))
      const valid = [draft.tokenLimit, draft.stepLimit, draft.minimumSteps, draft.minimumTurns].every(positive)
      const problem = !valid ? '续接阈值和达标线都需要填写正整数。'
        : !data.available ? '当前宿主没有可用的续接服务。'
        : !data.choices.length ? '暂无可用的压缩模型。'
        : !selected ? '请选择可用的压缩模型。' : ''
      const canSave = valid && (!draft.enabled || (data.available && selected))
      return h('form', { className: 'ar-settings', 'aria-label': '自动续接', onSubmit: e => {
        e.preventDefault(); if (canSave && !busy) submit('save')
      } }, sheet(),
        h('header', null, h('h3', null, '自动续接'), h('button', { type: 'button', className: 'ar-switch', role: 'switch',
          'aria-label': '开启自动续接', 'aria-checked': draft.enabled, disabled: busy, onClick: () => update({ enabled: !draft.enabled }) })),
        data.updateStatus && h(UpdateStatus, { status: data.updateStatus }),
        h('p', null, '6.3 Astra 主会话和各级子代理分别按自己的上下文和步数续接，保留原会话、聊天记录和父子关系。底栏开关只控制当前主会话。'),
        h('label', { className: 'ar-block' }, '压缩模型', compressionHint(),
          h('select', { 'aria-label': '压缩模型', disabled: busy || !data.choices.length, required: draft.enabled,
            value: selected ? key(draft) : '', onChange: e => {
              const [provider, model] = JSON.parse(e.target.value); update({ provider, model })
            } },
            !selected && h('option', { value: '', disabled: true }, draft.model ? '原压缩模型不可用，请重新选择' : '请选择压缩模型'),
            data.choices.map(row => h('option', { value: key(row), key: key(row) }, `${row.name} · ${row.provider} / ${row.model}`)))),
        compressionTotal(data.compressionCount),
        h('small', null, '所选模型根据对话文字和工具记录生成摘要。续接后仍由 6.3 Astra 工作。'),
        h('div', { className: 'ar-block' },
          h('div', { className: 'ar-heading' }, h('h4', null, '满足任一条件即续接'),
            h('button', { type: 'button', disabled: busy, onClick: () => update(data.defaults) }, '恢复默认阈值')),
          h('div', { className: 'ar-limits' }, number('tokenLimit', '上下文（tokens）'), h('span', null, '或'), number('stepLimit', '本段步数')),
          h('small', null, '首次设置的「续接轮数」对应本段步数。上下文、本段步数或待发送的助手消息条数达到对应阈值时，在下一步发送前续接。成功后本段步数归零，累计轮数和步数保留。')),
        h('div', { className: 'ar-block' },
          h('div', { className: 'ar-heading' }, h('h4', null, '会话达标线'),
            h('button', { type: 'button', disabled: busy, onClick: () => update({ minimumSteps: 16, minimumTurns: 1 }) }, '恢复默认达标线')),
          h('div', { className: 'ar-limits' }, number('minimumSteps', '步数合格线'), h('span', null, '且'), number('minimumTurns', '用户轮数至少')),
          h('small', null, '主会话和每个子代理分别按累计步数、用户轮数核验，不计继承的历史。达标线不触发续接。')),
        h('div', { className: 'ar-block' },
          h('div', { className: 'ar-heading' }, h('h4', null, '禁止 6.3 会话嵌套子代理'),
            h('button', { type: 'button', className: 'ar-switch', role: 'switch', 'aria-label': '禁止 6.3 会话嵌套子代理',
              'aria-checked': data.settings.blockNested63 !== false, disabled: busy, onClick: () => submit('setBlockNested63') })),
          h('small', null, '6.3 主会话可以创建直属子代理，但这些子代理不能再创建子代理。使用 6.3 的子代理也不能继续下派。切换后立即生效，不影响已有子代理的管理。')),
        h(VisualPreferences, { minimum: draft.minimumSteps }),
        h(Recent, { last: data.last }), problem && h('p', { role: 'alert' }, problem),
        h('footer', null, h('span', { role: error ? 'alert' : 'status' }, error || note), refresh,
          h('button', { type: 'submit', className: 'ar-save', disabled: busy || !canSave }, busy ? '处理中…' : '保存设置')))
    }

    function Icon() {
      return h('svg', { width: 18, height: 18, viewBox: '0 0 24 24', fill: 'none', stroke: 'currentColor', strokeWidth: 1.8,
        strokeLinecap: 'round', strokeLinejoin: 'round', 'aria-hidden': true },
        h('path', { d: 'M20 4v5h-5m5 0a8.5 8.5 0 0 0-16 1M4 20v-5h5m-5 0a8.5 8.5 0 0 0 16-1M10 9l5 3-5 3z' }))
    }

    function SessionSwitch({ sessionId }) {
      const [state, setState] = useState(null), [saving, setSaving] = useState(false), [error, setError] = useState('')
      const [group, bindGroup] = useState(null)
      const [switched, setSwitched] = useState(false)
      const displayProgress = useResumeEffects(group, state, sessionId)
      const pending = useRef(null)
      const run = React.useCallback(async enabled => {
        const writing = typeof enabled === 'boolean'
        // 写操作可取代未完成的读；轮询不能覆盖已经发出的写，也不重复提交。
        if (pending.current && (!writing || pending.current.writing)) return
        pending.current?.controller.abort()
        const controller = new AbortController()
        pending.current = { controller, writing }
        if (writing) { setSaving(true); setSwitched(false) }
        setError('')
        try {
          const body = writing ? { action: 'setAuto', sessionId, enabled } : { action: 'status', sessionId }
          const next = await api(body, controller.signal)
          if (!controller.signal.aborted) {
            setState(old => old?.progress && next.progress && sameFields(old, next, 'progress') && sameFields(old.progress, next.progress) ? old : next)
            setSwitched(writing)
          }
        } catch (e) {
          if (!controller.signal.aborted) { setState(null); setError(e.message) }
        } finally {
          if (!controller.signal.aborted) { pending.current = null; setSaving(false) }
        }
      }, [sessionId])
      useEffect(() => {
        const refresh = () => { if (document.visibilityState === 'visible') run() }
        refreshDocks.add(refresh)
        const unbind = onReturn(refresh)
        const timer = setInterval(refresh, 2500)
        const first = enterMain(sessionId) ? setTimeout(refresh, switchSettle) : (refresh(), null)
        return () => {
          clearTimeout(first); clearInterval(timer); refreshDocks.delete(refresh)
          unbind()
          pending.current?.controller.abort(); pending.current = null
        }
      }, [run])
      const allowed = state?.active && state.eligible
      const checked = !!(allowed && state.enabled)
      const p = displayProgress ?? state?.progress
      const hasProgress = Number.isSafeInteger(p?.steps)
      const counts = hasProgress ? ` · 本段 ${p.steps}/${p.stepLimit} 步，累计 ${p.turns} 轮 ${p.totalSteps} 步` : ''
      const hint = error ? `${error} · 点击刷新` : !state ? '正在读取本会话自动续接设置' : saving ? '正在保存本会话自动续接设置'
        : !state.active ? '全局自动续接已关闭，请在设置 → 自动续接中开启'
        : !state.eligible ? '仅可用的 6.3 Astra 主会话支持自动续接'
        : checked ? '已开启，点击关闭本会话自动续接' : '已关闭，点击开启本会话自动续接'
      const className = `ah-auto ar-dock${switched ? ' ah-ack' : ''}${state && !allowed ? ' ah-legacy' : ''}`
      return h('div', { className: 'dsh-auto-handoff', ref: bindGroup, role: 'group', 'aria-label': '自动续接',
        'data-auto': checked, 'data-resume': '', 'data-unconfirmed': error || !state ? '' : undefined }, sheet(),
        h('button', { type: 'button', className, title: hint + counts,
          'aria-label': error ? '刷新自动续接状态' : '自动续接', 'aria-description': hint + counts,
          'aria-pressed': checked, 'aria-busy': saving || (!state && !error), disabled: !error && (!allowed || saving),
          onClick: () => error ? run() : run(!checked) }, h('span', { className: 'ah-sheen', 'aria-hidden': true }),
          error ? '续接 · 刷新' : '自动续接', hasProgress && h('small', null, `${p.steps}/${p.stepLimit}`)))
    }

    const noopSubscribe = () => () => {}
    function Dock({ sessionId, useSession, useSessionRetainInfo, catalog }) {
      const main = useSessionRetainInfo(sessionId, info => info?.retainedBy?.mainView > 0)
      const ordinary = useSession(s => !s.removed && !s.subagent && !['side', 'subagent'].includes(s.origin))
      const origin = React.useSyncExternalStore(catalog?.subscribe ?? noopSubscribe, () => catalog?.getSnapshot()?.byId?.[sessionId]?.origin)
      if (!sessionId || !main || !ordinary || ['side', 'subagent'].includes(origin)) return null
      return h(SessionSwitch, { key: sessionId, sessionId })
    }

    function installLines(ctx) {
      const kind = 'auto-resume-line', batches = new Map()
      // 同批挂载的多行只查一次；按完整历史编号，分页上翻不改变已经显示的段号。
      function order(sessionId) {
        if (!batches.has(sessionId)) batches.set(sessionId, Promise.resolve().then(async () => {
          batches.delete(sessionId)
          const { ids } = await api({ action: 'resumeLines', sessionId })
          return new Map(ids.map((id, index) => [id, index + 1]))
        }))
        return batches.get(sessionId)
      }
      function ResumeLine({ sessionId, node: { id } }) {
        const [row, setRow] = useState(null)
        useEffect(() => {
          let live = true
          order(sessionId).then(ids => {
            const n = ids.get(id)
            if (live && n) setRow({ sessionId, id, n })
          }).catch(() => { /* 历史暂不可用时，保留宿主原有摘要，不猜测段号。 */ })
          return () => { live = false }
        }, [sessionId, id])
        if (!row || row.sessionId !== sessionId || row.id !== id) return null
        const n = row.n, title = `自动续接：第 ${n} 段 → 第 ${n + 1} 段`
        return h(React.Fragment, null, sheet(), h('div', { className: 'ar-resume-line', role: 'separator', title, 'aria-label': title, dir: 'ltr' },
          h('span', null, `${n}→${n + 1}`)))
      }
      ctx.uiConversation.events.register({
        kind, target: 'chat',
        match(event) {
          if (event.type !== 'user/message' || event.surfaceOp?.op !== 'replace') return null
          const { source, content } = event.data
          return source?.kind === 'compact-checkpoint' && source.sourceCommandId === undefined && source.compactionId &&
            content?.some(b => b.type === 'text' && b.text === '【自动续接 · 工作摘要】\n')
            ? { id: source.compactionId, role: 'start' } : null
        },
        start: (_, match) => ({ seq: match.event.seq }), update: context => context.state,
        buildViewNode: c => c.start ? { kind, key: c.key, id: c.id, target: 'chat', anchorSeq: c.start.event.seq - .01,
          location: c.start.location, visibility: 'visible', groupTree: 'turn', data: c.state } : null,
      })
      const name = 'conversation.chat.node'
      ctx.slots.inject(name, () => ctx.slots.register({ name, key: kind }, ResumeLine))
    }

    return {
      inject: ['slots', 'sessions', 'layout', 'uiWorkspace', 'uiConversation'],
      apply(ctx) {
        installVisuals(ctx)
        for (const [name, component] of [['settings.section', Settings], ['settings.section.icon', Icon]]) {
          ctx.slots.inject(name, () => ctx.slots.register({ name, id: 'auto-resume', order: 546, label: '自动续接', inject: () => ({}) }, component))
        }
        const list = ctx.sessions?.list, name = 'conversation.composer.dock'
        const catalog = list && { subscribe: list.subscribe?.bind(list), getSnapshot: () => list.getSnapshot() }
        ctx.slots.inject(name, () => ctx.slots.register({ name, id: 'dsh-auto-resume', order: 5, inject: () => ({ catalog }) }, Dock))
        if (ctx.uiConversation?.events) installLines(ctx)
      },
    }
  },
})
