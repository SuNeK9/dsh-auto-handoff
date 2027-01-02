window.__ModuleLoader__.load({
  id: '@local/dsh-auto-handoff',
  factory(require) {
    const React = require('react');
    const h = React.createElement;
    // 0.2 的 primitives 为根导出，NEXT/0.4 为 client 导出；旧壳未提供时走工厂及本地后备。
    let primitives;
    function uiPrimitives() {
      if (primitives) return primitives;
      for (const key of ['@deepseek-ai/dsh-client-ui-primitives/client', '@deepseek-ai/dsh-client-ui-primitives']) {
        try { const ui = require(key); if (ui?.MarkdownText) return primitives = ui; } catch { /* 不要求宿主预装额外插件 */ }
      }
      return primitives = {};
    }
    const dock = 'conversation.composer.dock';
    const phases = {
      idle: '监测中', requesting: '正在请求交接', waiting: '等待交接单',
      creating: '正在新建会话', sending: '正在发送', done: '已交接',
      paused: '已暂停', cancelled: '已停止', completed: '任务已完成',
    };
    const busy = new Set(['requesting', 'waiting', 'creating', 'sending']);
    const startable = new Set(['idle', 'cancelled', 'completed']);

    const defaultSteps = 16;
    const earlyCount = (steps, minimum = defaultSteps) => Number.isSafeInteger(steps) && steps >= 0 && steps <= minimum;
    const usesSegments = modules => modules.getSnapshot().automation?.mode === 'resume';
    function activityOf(snapshot, id) {
      const p = snapshot?.projectionsBySession?.[id];
      if (p?.error || p?.state === 'error') return;
      return p?.values?.monActivity ?? snapshot?.byId?.[id]?.projectionValues?.monActivity;
    }
    const outdated = '插件后台版本过旧，请更新并完全重启 DSH';
    function handoffError(state) {
      const error = state?.error;
      if (state?.phase !== 'paused' || state.handoffPolicy != null || !error) return error;
      // 仅解释旧后台返回的具体拦截信息，缺少标记本身不改变任何交接操作。
      const oldGate = /^(?:子代理或其后代仍在运行、驻留或清退，|子代理仍在运行或清退中，等待宿主结算$|\d+ 个子代理或后代未达门槛（[^）]+(?:\/17 轮|至少 17 轮有效工作)）|无法核实子代理自有历史、停写状态和有效工作轮数，|外部子代理无法核实停写、后台作业及有效轮数，|无法安全中断部分运行中的旧子代理或后代，)/u;
      return oldGate.test(error) ? '旧版后台，需更新插件并完全重启 DSH。请先核对原会话进度再重试。' : error;
    }

    function sameFields(a, b, skip) {
      for (const k in a) if (k !== skip && a[k] !== b[k]) return false;
      for (const k in b) if (!(k in a)) return false;
      return true;
    }
    async function request(payload, signal) {
      const response = await postJSON('api/auto-handoff', payload, signal);
      const result = await response.json().catch(() => null);
      if (!response.ok) throw new Error(result?.error || `交接服务异常（HTTP ${response.status}）`);
      if (result?.sessionId !== payload.sessionId || !Object.hasOwn(phases, result.phase)) {
        throw new Error('交接服务返回了其他会话或未知状态');
      }
      return result;
    }

    const resumeKey = '@local/dsh-auto-handoff:reload';
    function takeReload() {
      // 只在原页面 pagehide 后、真刷新时接一次；普通打开/复制标签页不能冒领。
      try {
        const saved = sessionStorage.getItem(resumeKey);
        sessionStorage.removeItem(resumeKey);
        if (saved && performance.getEntriesByType('navigation')[0]?.type === 'reload') {
          return JSON.parse(saved);
        }
      } catch { /* 存储不可用时保守地启用新身份。 */ }
    }

    // 只合并连续切换中短暂停留的底栏读数与玻璃测绘。正文、选择、草稿及用户操作仍由宿主立即处理。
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
    function observe(ctx, sessionId, emit, resume, modules, signals) {
      const initial = modules?.getSnapshot();
      let minimum = initial?.minimumSteps, mode = initial?.automation?.mode, available = initial?.resumeAvailable;
      let syncingMode = false;
      const stopRule = modules?.subscribe(() => {
        const next = modules.getSnapshot();
        const minimumChanged = minimum !== next.minimumSteps;
        minimum = next.minimumSteps;
        const nextMode = next.automation?.mode;
        const changed = nextMode && (mode !== nextMode || (nextMode === 'resume' && available !== next.resumeAvailable));
        mode = nextMode;
        available = next.resumeAvailable;
        if (!live) return;
        if (!changed) {
          if (minimumChanged && state) update();
          return;
        }
        // 模式切换时立即撤下旧操作。旧读可抢占；在途写不重发，写完再读新模式。
        if (!state && pending?.action === 'status') return update();
        syncingMode = true;
        failure = autoError = '';
        if (pending && !['status', 'view'].includes(pending.action)) return update();
        pending?.controller.abort();
        pending = undefined;
        refresh();
      });
      let owner = resume?.sessionId === sessionId && resume.id && resume.owner || crypto.randomUUID();
      const retention = ctx.sessions.retainInfo(sessionId);
      let live = true;
      let state, pending, timer, failure, autoError;
      // 订阅宿主已有的投影；跨过合格线或同一步写入续接时，不等下次状态轮询才切换窗口颜色。
      const list = ctx.sessions.list;
      const activity = () => activityOf(list?.getSnapshot?.(), sessionId);
      let projected = activity();
      const stopActivity = list?.subscribe?.(() => {
        const next = activity();
        if (next?.segmentSteps === projected?.segmentSteps && next?.ownSteps === projected?.ownSteps) return;
        projected = next;
        if (live && state && resumeMode()) update();
      });

      function current() {
        return live && retention.getSnapshot().retainedBy.mainView > 0
          && ctx.layout.panelInfo.getSnapshot().activePanelId === null;
      }

      function active() {
        return current() && document.visibilityState === 'visible' && document.hasFocus();
      }

      function remember() {
        if (!current() || !busy.has(state?.phase) || state.owner !== owner || !state.id) return;
        try {
          sessionStorage.setItem(resumeKey, JSON.stringify({ sessionId, owner, id: state.id }));
        } catch { /* 不要求浏览器允许存储。 */ }
      }

      function resumeMode() {
        return (syncingMode || !state ? mode : state.automationMode) === 'resume';
      }

      function hasSwitch(value = state) {
        const enabled = value?.automationMode === 'resume' ? value.resumeEnabled : value?.autoEnabled;
        return typeof enabled === 'boolean' && typeof value.autoRevision === 'string' && !!value.autoRevision;
      }

      function allowed(action) {
        if (!live || (pending && pending.action !== 'status')) return false;
        if (action === 'status') return !pending && (syncingMode || state?.phase !== 'done');
        if (!state || failure || syncingMode) return false;
        if (resumeMode()) return action === 'setAuto' && !autoError && state.phase !== 'done' && state.resumeEligible === true && hasSwitch();
        if (action === 'cancel') return !!state.id && (state.phase === 'paused' || busy.has(state.phase));
        if (state.alwaysMonitor !== true) return false;
        if (action === 'setAuto') return !autoError && state.automationMode !== 'off' && state.autoEligible === true && state.phase !== 'done' && hasSwitch();
        if (action === 'continue') return state.phase === 'completed' && !!state.id && state.directContinue === true;
        if (action === 'start') return state.phase === 'idle' || state.phase === 'cancelled';
        return action === 'retry' && state.phase === 'paused' && !!state.id;
      }

      // 视图相同也要核对操作绑定：新任务或新修订号不能沿用旧按钮回调。
      let lastView, lastId, lastRevision;
      function publish(view) {
        const controls = lastView?.controls;
        if (lastId === state?.id && lastRevision === state?.autoRevision && controls?.length === view.controls.length &&
            sameFields(lastView, view, 'controls') && view.controls.every((item, i) =>
              !!item.run === !!controls[i].run && sameFields(controls[i], item, 'run'))) return;
        lastId = state?.id;
        lastRevision = state?.autoRevision;
        lastView = view;
        emit(view);
      }
      function update(switched = false) {
        const phase = state?.phase;
        const legacy = state && state.alwaysMonitor !== true;
        const saving = pending?.action === 'setAuto';
        const sending = pending && pending.action !== 'status' && !saving;
        const controls = [];
        const button = (action, label, title) => {
          const id = state?.id;
          controls.push({ action, label, title, run: allowed(action) ? () => id === state?.id && run(action) : undefined });
        };
        // 投影与状态响应可能交错：累计较大者更新；同一步刚续接时，本段较小者更新。
        const progress = resumeMode() ? state?.resumeProgress : undefined;
        if (progress && projected?.segmentSteps === undefined) signals.remember(sessionId, progress);
        const listed = resumeMode() ? signals.segment(sessionId, projected) : undefined;
        const fromList = Number.isSafeInteger(listed) &&
          (!progress || projected.ownSteps > progress.totalSteps ||
            (projected.ownSteps === progress.totalSteps && listed < progress.steps));
        const windowSteps = fromList ? listed : progress ? progress.steps : state?.steps;
        const earlySteps = (state?.autoModel === true || state?.autoEligible === true || state?.resuming === true) && earlyCount(windowSteps, minimum);
        const projectionOnly = state?.projectionOnly === true && !progress;
        if (resumeMode()) {
          const loading = !state || syncingMode;
          const unsupported = !loading && (!hasSwitch() || typeof state.resumeEligible !== 'boolean');
          const problem = failure || autoError || (unsupported ? outdated : '');
          const refreshing = pending?.action === 'status' && (loading || !!problem);
          const eligible = !loading && !unsupported && phase !== 'done' && state.resumeEligible === true;
          const checked = eligible && state.resumeEnabled;
          const action = problem ? 'status' : 'setAuto';
          const revision = state?.autoRevision;
          const error = problem ? `${problem} · 点击「自动续接」刷新` : '';
          const counts = progress ? ` · 本段 ${windowSteps}/${progress.stepLimit} 步，累计 ${progress.turns} 轮 ${fromList ? projected.ownSteps : progress.totalSteps} 步` : '';
          const hint = refreshing ? '正在刷新本会话自动续接设置'
            : problem ? error : loading ? '正在读取本会话自动续接设置'
            : saving ? '正在保存本会话自动续接设置'
            : phase === 'done' ? '本会话已交接，不能更改自动续接设置。'
            : state.resumeAvailable === false ? '当前会话预设没有可用的续接服务。'
            : !eligible ? '仅在线的 6.3 Astra 主会话可使用此开关。'
            : (checked ? '已开启，点击关闭本会话自动续接' : '已关闭，到线也不会自动续接，点击开启') + counts;
          const runAction = allowed(action) ? () => resumeMode() && state?.autoRevision === revision && run(action) : undefined;
          return publish({
            resume: true, hint, monitor: checked && !problem, earlySteps, projectionOnly, switched,
            // 续接始终只占一个按钮，写入与刷新由按钮自身反馈，不插入状态文字。
            restricted: !eligible && !problem, compact: true, busy: false, status: hint, error,
            controls: [{ action, label: '自动续接', title: hint, checked, saving: saving || refreshing, run: runAction }],
          });
        }
        if (!state || syncingMode) {
          if (failure) button('status', '刷新', '重新读取会话状态');
          return publish({ status: failure ? '同步失败' : '同步中', error: failure, earlySteps: false, controls });
        }
        const missingReceipt = phase === 'paused' && state.error === '旧会话未返回本次交接就绪标记，请检查回复';
        const retryReceipt = missingReceipt || (phase === 'paused' && state.retryReceipt === true);
        if (phase === 'paused') button('retry', '重试', retryReceipt ? '核对最新回复是否只有一行回执，不重新请求备单' : '重试本次交接');
        else if (phase === 'completed') button('continue', '继续任务', state.directContinue ? '直接打开同项目新会话，不向旧对话发消息；未说明新需求时先询问' : outdated);
        else if (phase === 'done') {
          const target = state.targetId;
          if (typeof target === 'string' && target.trim() && target !== sessionId) {
            controls.push({ action: 'open', label: '打开新会话', title: `打开已交接的会话 ${target}，不会重新创建`, run: async () => {
              if (!active() || state.phase !== 'done' || state.targetId !== target) return;
              try { await ctx.uiWorkspace.openSession(target); }
              catch { if (live) { failure = `未能打开会话 ${target}`; update(); } }
            } });
          }
        } else button('start', '立即交接', '开新会话接续当前项目，任务已完成也会交接成果');
        const source = { context: '已达到上下文触发交接线', steps: '已达到步数交接线', manual: '手动交接' }[state.reason];
        const supported = !legacy && state.automationMode !== 'off' && state.autoEligible === true && phase !== 'done';
        const restricted = !legacy && (state.automationMode === 'off' || state.autoEligible === false) && phase !== 'done';
        const monitor = !failure && !autoError && supported && state.autoEnabled !== false;
        if (!failure && !autoError && (supported || restricted) && hasSwitch()) {
          const { autoRevision } = state;
          const title = state.automationMode === 'off' ? '自动模式已全部关闭，可在设置 → 老Mon 模块切换。'
            : restricted ? '仅 6.3 Astra 或 gemini-4-neon-high 可自动交接，仍可手动交接'
            : saving ? '正在保存本会话自动交接设置'
            : monitor ? '已开启，达到上下文触发交接线或步数交接线时自动交接。点击关闭本会话后续自动交接，不停止本次交接'
            : '已关闭，点击恢复自动监测，不会立即交接';
          controls.push({ action: 'setAuto', label: '自动交接', checked: monitor, saving, title,
            run: allowed('setAuto') ? () => !resumeMode() && state?.autoRevision === autoRevision && run('setAuto') : undefined });
        }
        if (failure && phase !== 'done') button('status', '刷新', '重新读取交接状态');
        else if (busy.has(phase) || phase === 'paused') {
          button('cancel', '停止本次交接', '只停止当前接力，不撤回已发送的请求，不改变自动交接开关');
        }
        if (autoError && !failure) button('status', '刷新', '核对本会话自动交接设置');
        const hint = phase === 'idle' ? (autoError || (monitor ? '达到上下文触发交接线或步数交接线时自动交接'
          : state.automationMode === 'off' ? '自动模式已全部关闭，仍可手动交接'
          : supported ? '本会话已关闭自动交接，仍可手动交接' : '仅 6.3 Astra 或 gemini-4-neon-high 主会话自动交接，仍可手动交接'))
          : phase === 'done' && state.targetId ? `已交接至会话 ${state.targetId}`
          : phase === 'completed' ? '原任务已完成，还要加功能请点“继续任务”'
          : phase === 'cancelled' ? '已停止本次交接，自动交接设置未变'
          : state?.waitingFor || source;
        const upgrade = (legacy && phase !== 'done') || (phase === 'completed' && !state.directContinue) || (supported && !hasSwitch());
        publish({
          hint, monitor, earlySteps, retryReceipt, projectionOnly, restricted, switched,
          status: sending ? ({ cancel: '正在停止', continue: phases.creating }[pending.action] || '正在请求交接')
            : failure && phase !== 'done' ? '同步失败' : state?.waitingFor ? '等待收尾' : phase === 'idle' && !monitor ? '未监测' : phases[phase] || '同步中',
          compact: !failure && !sending && phase === 'idle',
          busy: !failure && (sending || busy.has(phase)),
          error: failure || autoError || (!sending && !missingReceipt && handoffError(state)) || (upgrade ? outdated : ''), controls,
        });
      }

      function keepViewed() {
        // 历史查看器可能不持有写入实例。仅续期查看保护，不消费状态、不再次导航。
        if (!live || !retention.getSnapshot().retainedBy.mainView) return;
        timer = setTimeout(async () => {
          if (!live || !retention.getSnapshot().retainedBy.mainView) return;
          const controller = new AbortController();
          pending = { action: 'view', controller };
          const timeout = setTimeout(() => controller.abort(), 8000);
          controller.signal.addEventListener('abort', () => clearTimeout(timeout), { once: true });
          try { await request({ sessionId, owner, action: 'view' }, controller.signal); }
          catch { /* 断线不触发导航或交接。 */ }
          finally {
            clearTimeout(timeout);
            if (pending?.controller === controller) {
              pending = undefined;
              keepViewed();
            }
          }
        }, 15000);
      }

      async function run(action) {
        if (!allowed(action) || (action !== 'status' && !active())) return;
        clearTimeout(timer);
        // 写操作抢占尚未完成的旧读；即便传输未响应 abort，也不让迟到的结果覆盖新状态。
        pending?.controller.abort();
        const controller = new AbortController();
        const isResume = resumeMode();
        pending = { action, controller };
        const timeout = setTimeout(() => controller.abort(), 15000);
        controller.signal.addEventListener('abort', () => clearTimeout(timeout), { once: true });
        if (action !== 'status' || failure || autoError || syncingMode || !state) update();
        try {
          const binding = action === 'setAuto' ? { autoRevision: state.autoRevision, ...(isResume
            ? { automationMode: 'resume', enabled: !state.resumeEnabled } : { enabled: !state.autoEnabled }) }
            : action === 'continue' ? { completedId: state.id }
            : ['retry', 'cancel'].includes(action) ? { jobId: state.id } : {};
          const result = await request({ sessionId, action, owner, ...binding, active: active(), viewing: true }, controller.signal);
          if (!live || pending?.controller !== controller) return;
          controller.signal.throwIfAborted();
          if (action === 'status') syncingMode = false;
          if (action === 'setAuto' && (!hasSwitch(result) || result.autoRevision === binding.autoRevision || (isResume
            ? result.automationMode !== 'resume' || result.resumeEnabled !== binding.enabled || typeof result.resumeEligible !== 'boolean'
            : result.automationMode === 'resume' || result.automationMode === 'off' || result.autoEnabled !== binding.enabled))) {
            throw new Error('后台未返回新的开关状态，请刷新后核对');
          }
          if (action === 'setAuto' || action === 'cancel') {
            // 这两种回执只返回控制状态，不再读取步数；正常轮询含 null 时仍须清掉旧读数。
            if (!Object.hasOwn(result, 'steps')) result.steps = state?.steps;
            if (result.automationMode === 'resume' && !Object.hasOwn(result, 'resumeProgress')) result.resumeProgress = state?.resumeProgress;
          }
          if (result.autoEligible === undefined && ['cancel', 'continue'].includes(action)) result.autoEligible = state?.autoEligible;
          const observedId = resume?.id ?? (busy.has(state?.phase) ? state.id : undefined);
          const follow = ['start', 'continue', 'retry'].includes(action) || (action === 'status' && startable.has(state?.phase))
            || (['status', 'setAuto'].includes(action) && observedId && observedId === result.id);
          if (resume && result.id !== resume.id) owner = crypto.randomUUID();
          resume = undefined;
          state = result;
          failure = autoError = '';
          // done 为终态，不再轮询；失焦或已导航时也不在稍后抢回视图。
          if (!resumeMode() && follow && state.phase === 'done' && state.owner === owner && active()
              && typeof state.targetId === 'string' && state.targetId.trim() && state.targetId !== sessionId) {
            await ctx.uiWorkspace.openSession(state.targetId);
          }
        } catch (error) {
          if (!live || pending?.controller !== controller) return;
          if (state?.phase === 'done' && !syncingMode && !resumeMode()) {
            failure = `未能自动切换，请手动打开会话 ${state.targetId}`;
          } else {
            if (action === 'status') state = state && { ...state, steps: null, resumeProgress: undefined, projectionOnly: false };
            const message = controller.signal.aborted ? (isResume ? '续接状态请求超时' : '交接状态请求超时') : String(error?.message || error);
            const prefix = { start: '发起交接', continue: '继续任务', retry: '重试交接', cancel: '停止本次交接' }[action];
            if (action === 'setAuto') autoError = `${isResume ? '自动续接' : '自动交接'}设置未确认：${message}`;
            else failure = prefix ? `${prefix}未确认：${message}` : message;
          }
        } finally {
          clearTimeout(timeout);
          if (live && pending?.controller === controller) {
            pending = undefined;
            if (syncingMode && action !== 'status') return refresh();
            update(action === 'setAuto' && !autoError && !failure && (isResume ? state?.resumeEligible : state?.autoEligible) === true);
            if (syncingMode || state?.phase !== 'done') {
              const delay = failure || !active() ? 6000 : !busy.has(state?.phase) ? 2500 : action === 'continue' ? 120 : 1000;
              timer = setTimeout(refresh, delay);
            } else keepViewed();
          }
        }
      }

      function refresh() { void run('status'); }
      const unbind = onEvents([window, ['focus', 'blur'], refresh], [window, ['pagehide'], remember],
        [document, ['visibilitychange'], refresh]);
      refresh();
      return () => {
        live = false;
        stopRule?.();
        stopActivity?.();
        clearTimeout(timer);
        pending?.controller.abort();
        unbind();
      };
    }

    // 三版 AppFrame 都有直接子层 data-shell-overlay。只修饰内容窗口，不动系统标题栏、拖动区或布局尺寸。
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
      .dsh-auto-handoff .ah-receipt-hint { font-size:11px; font-weight:700; line-height:18px;
        padding:1px 5px; border:1px solid #e4a126; border-radius:5px; color:#763600; background:#fff0c2; }
      .dsh-auto-handoff button:disabled { opacity:.5; cursor:not-allowed; }
      .dsh-auto-handoff button:hover:not(:disabled) { background:var(--dsw-alias-interactive-bg-hover); }
      .dsh-auto-handoff button:focus-visible { outline:2px solid var(--dsw-alias-brand-primary,currentColor); outline-offset:1px; }
      /* 开关本色只表示开关状态；反光独立绘在文字下，不占布局和指针区域。 */
      .dsh-auto-handoff[data-auto] { --ah-period:2s; }
      .dsh-auto-handoff[data-auto=false] { --ah-glow:#ef385c; }
      .dsh-auto-handoff[data-auto=true] { --ah-glow:#09d897; }
      .mon-continue { --mon-source:#248aff; display:inline-flex; align-items:center; justify-content:center;
        flex:none; gap:3px; height:28px; padding:0 9px 0 7px; box-sizing:border-box; border:1px solid #488ff454;
        border-radius:var(--dsw-radius-sm,8px); background-color:#428eff14; color:var(--dsw-alias-label-primary,inherit);
        font:500 13px/20px var(--dsw-font-family,system-ui); white-space:nowrap; cursor:pointer;
        transition:background-color .15s,box-shadow .15s; }
      .mon-continue svg { color:var(--mon-source); }
      .mon-continue:hover:not(:disabled) { background-color:#428eff2b; box-shadow:0 2px 9px #3687ff33; }
      .mon-continue:active:not(:disabled), .mon-continue[aria-busy=true] { background-color:#428eff44; }
      .mon-continue:focus-visible { outline:2px solid var(--mon-source); outline-offset:2px; }
      .mon-continue:disabled { opacity:.55; cursor:default; }
      .mon-continue[aria-busy=true] { cursor:progress; }
      .mon-continue[data-failed] { border-color:#ef385c; }
      @container (width <= 460px) { .mon-continue { padding-inline:6px; } .mon-continue svg { display:none; } }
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

    // 显示偏好仅在本地生效，不读写会话或自动交接状态。浏览器禁用存储时仍可在本页切换。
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
      handoff: displayPreference('@local/dsh-auto-handoff:show-glow'),
      resume: displayPreference('@local/dsh-auto-handoff:resume-glow'),
      sidebar: displayPreference('@local/dsh-auto-handoff:sidebar-green'),
    };
    const subscribeGlow = glowStores.handoff.subscribe;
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
    function GlowSettings({ minimum = defaultSteps, target }) {
      const preference = glowStores[target];
      const sidebar = target === 'sidebar';
      const title = { sidebar: '显示侧栏绿框', handoff: '显示交接绿框', resume: '显示续接绿框' }[target];
      const hint = sidebar
        ? `自动续接看本段步数，其他模式看累计步数。6.3 Astra 或 gemini-4-neon-high 主会话从第 ${minimum + 1} 步起显示常亮绿框。关闭只隐藏常规绿框。子代理自身累计步数或轮数不足时，仍显示红框。`
        : target === 'resume'
        ? `每次续接后，本段 0–${minimum} 步始终显示红框。第 ${minimum + 1} 步起，本会话开启自动续接时显示窗口绿框。隐藏绿框不影响续接或红框。`
        : `仅控制当前窗口的自动交接绿光。6.3 Astra 或 gemini-4-neon-high 累计 0–${minimum} 步时始终显示红光。`;
      return h('label', null, h('span', null, title, h('small', null, hint)),
        h('input', { type: 'checkbox', role: 'switch', className: `mon-toggle ${sidebar ? 'ah-sidebar-toggle' : 'ah-glow-toggle'}`,
          'aria-label': title, checked: useDisplayPreference(preference), onChange: preference.change }));
    }

    // 所有循环动画共享文档时间原点。隐藏时不用绘制或跑定时器，重挂时首帧直接追上当前相位。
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
      const frame = botElement('div', 'mon-window-glow'), pulse = botElement('div', 'mon-window-pulse');
      frame.style.opacity = '0';
      frame.setAttribute('aria-hidden', 'true');
      // 样式与动画由窗口单例持有，插槽短暂卸载不会让时间轴归零。
      const sheet = botElement('style', '', glowStyle);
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
            const strip = botElement('div', 'mon-bit-edge');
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
        const point = botElement('i', back ? 'mon-comet-tail' : 'mon-comet-head');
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
        // 此时交接按钮已经就绪，分帧准备纹理，不在挂载全窗层的同时编码。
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
        part = botElement('span', name);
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
            map = botElement('span', 'mon-light-map');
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

    const composerSheet = { href: 'mon-composer-1.5.8', precedence: 'mon-composer' };
    function ContinueButton({ sessionId, sessions, locked }) {
      const button = React.useRef(null);
      const [sending, setSending] = React.useState(false);
      const [error, setError] = React.useState('');
      React.useEffect(() => watchReflections(button.current), []);
      async function send() {
        setSending(true);
        setError('');
        try {
          // 与宿主 Conversation.send 一样投递一条纯文本；不接管编辑器、附件、命令或引用。
          const session = sessions.binding(sessionId)?.session;
          if (!session) throw new Error('会话已关闭');
          const result = await session.prompt([{ type: 'text', text: '继续' }], 'queue');
          if (!result.ok) setError(result.error.message);
        } catch (e) { setError(e.message || '会话不可用'); }
        finally { setSending(false); }
      }
      return h(React.Fragment, null,
        h('button', { ref: button, className: 'mon-continue', type: 'button', disabled: locked || sending,
          'aria-busy': sending, 'data-failed': error ? '' : undefined,
          title: error ? `发送失败：${error}` : '发送「继续」', onMouseDown: e => e.preventDefault(), onClick: send },
          h('svg', { width: 14, height: 14, viewBox: '0 0 16 16', fill: 'none', 'aria-hidden': true },
            h('path', { d: 'M3 3.5 7.5 8 3 12.5 M8 3.5 12.5 8 8 12.5', stroke: 'currentColor', strokeWidth: 1.75,
              strokeLinecap: 'round', strokeLinejoin: 'round' })), '继续'),
        h('style', composerSheet, style));
    }

    function Handoff({ sessionId, watchHandoff, inConversation }) {
      const [view, setView] = React.useState(null);
      const [group, bindGroup] = React.useState(null);
      React.useEffect(() => group && inConversation ? watchReflections(group) : undefined, [group, inConversation]);
      React.useEffect(() => {
        if (!enterMain(sessionId)) return watchHandoff(sessionId, setView);
        // 极短暂停留不建立轮询和投影订阅；离开后也不会挂载上一个会话的按钮。
        let stop;
        const timer = setTimeout(() => { stop = watchHandoff(sessionId, setView); }, switchSettle);
        return () => { clearTimeout(timer); stop?.(); };
      }, [sessionId, watchHandoff]);
      const auto = view?.controls.find(c => c.checked !== undefined);
      const green = useDisplayPreference(view?.resume ? glowStores.resume : glowStores.handoff);
      const early = view?.earlySteps === true;
      const showGlow = inConversation && (early || (green && view?.monitor && auto?.checked));
      React.useEffect(() => showGlow ? lightFrame(early) : undefined, [showGlow, early]);
      if (!view) return null;
      return h('div', { className: 'dsh-auto-handoff', role: 'group', 'aria-label': view.resume ? '自动续接' : '自动交接', 'data-auto': auto?.checked,
        'data-resume': view.resume ? '' : undefined, 'data-unconfirmed': view.resume && view.error ? '' : undefined,
        ref: bindGroup, onAnimationStart: onButtonAnimation },
        h('style', composerSheet, style),
        view.busy && !view.compact && h('progress', { 'aria-label': view.status }),
        !view.compact && h('span', { role: 'status', title: view.hint, 'aria-description': view.hint }, view.status),
        ...view.controls.flatMap(({ action, label, title, run, checked, saving }) => {
          const props = { key: action === 'continue' ? '立即交接' : label, type: 'button', title: view.resume && saving ? undefined : title, 'aria-description': title, disabled: !run, onClick: run };
          if (action === 'retry' && view.retryReceipt) return [h('button', props, label),
            h('small', { key: 'receipt-hint', className: 'ah-receipt-hint' }, '请让模型只回复一行回执')];
          if (action === 'start' || action === 'continue') props.className = 'ah-start';
          if (checked === undefined) return h('button', props, label);
          const className = `ah-auto${view.switched ? ' ah-ack' : ''}${view.restricted ? ' ah-legacy' : ''}`;
          return h('button', { ...props, className, 'aria-pressed': checked, 'aria-busy': saving,
            'aria-disabled': !run, disabled: !run && !saving }, h('span', { className: 'ah-sheen', 'aria-hidden': true }), label);
        }),
        !view.resume && view.error && h('span', { role: 'alert', title: view.error }, view.error));
    }

    function Decoration({ sessionId, useSession, useSessionRetainInfo, watchHandoff, catalog, panel }) {
      const eligible = useSession(s => !s.removed && !s.subagent && !['subagent', 'side'].includes(s.origin));
      const main = useSessionRetainInfo(sessionId, info => info?.retainedBy.mainView > 0);
      const origin = () => catalog?.getSnapshot()?.byId?.[sessionId]?.origin;
      const kind = React.useSyncExternalStore?.(catalog?.subscribe ?? subscribeGlow, origin) ?? origin();
      const visible = () => !panel || panel.getSnapshot().activePanelId === null;
      const inConversation = React.useSyncExternalStore?.(panel?.subscribe ?? subscribeGlow, visible) ?? visible();
      if (!eligible || !main || ['subagent', 'side'].includes(kind)) return null;
      return h(Handoff, { key: sessionId, sessionId, watchHandoff, inConversation });
    }

    // 管家只用本地图片。切掉与边缘底色连通的像素，不把主体内部同色的眼白等挖空。
    function cutBorder(canvas, tolerance) {
      const g = canvas.getContext('2d', { willReadFrequently: true });
      const { width: w, height: h } = canvas;
      const image = g.getImageData(0, 0, w, h), rgba = image.data;
      const queue = new Uint32Array(w * h), seen = new Uint8Array(w * h);
      const corners = [0, w - 1, w * (h - 1), w * h - 1].filter(i => rgba[i * 4 + 3] > 200);
      if (!corners.length) return;
      const delta = (i, j) => Math.max(...[0, 1, 2].map(k => Math.abs(rgba[i * 4 + k] - rgba[j * 4 + k])));
      const score = i => corners.reduce((s, j) => s + delta(i, j), 0);
      const bg = corners.sort((i, j) => score(i) - score(j))[0];
      let n = 0;
      function visit(i) {
        if (seen[i]) return;
        seen[i] = 1;
        const d = delta(i, bg);
        if (d <= tolerance) { rgba[4 * i + 3] = 0; queue[n++] = i; }
        else if (d < tolerance + 12) rgba[4 * i + 3] *= (d - tolerance) / 12;
      }
      for (let x = 0; x < w; x++) { visit(x); visit(w * (h - 1) + x); }
      for (let y = 0; y < h; y++) { visit(y * w); visit(y * w + w - 1); }
      for (let index = 0; index < n; index++) {
        const i = queue[index];
        if (i % w) visit(i - 1);
        if ((i + 1) % w) visit(i + 1);
        if (i >= w) visit(i - w);
        if (i < w * (h - 1)) visit(i + w);
      }
      g.putImageData(image, 0, 0);
    }

    function AvatarEditor({ avatar, onChange, fallback, store, botId }) {
      const [photo, setPhoto] = React.useState(null);
      useBotDraft(store, botId, !!photo);
      const [error, setError] = React.useState('');
      const [adjust, setAdjust] = React.useState({ x: 0, y: 0, zoom: 1, cut: false, tolerance: 35 });
      const preview = React.useRef(null), drag = React.useRef(null), serial = React.useRef(0);
      const { x, y, zoom, cut, tolerance } = adjust;
      async function choose(e) {
        const file = e.target.files?.[0];
        e.target.value = '';
        if (!file) return;
        const seq = ++serial.current;
        setError('');
        if (!['image/png', 'image/jpeg', 'image/webp'].includes(file.type) || file.size > 10 * 1024 ** 2) {
          setError('请选择 10 MB 以内的 PNG、JPEG 或 WebP。'); return;
        }
        let bitmap;
        try {
          bitmap = await createImageBitmap(file);
          if (seq !== serial.current) return;
          const { width, height } = bitmap;
          if (width * height > 32000000 || Math.min(width, height) < 16) throw new Error();
          const original = document.createElement('canvas');
          const scale = Math.min(1, 1280 / Math.max(width, height));
          original.width = Math.max(1, Math.round(width * scale));
          original.height = Math.max(1, Math.round(height * scale));
          original.getContext('2d').drawImage(bitmap, 0, 0, original.width, original.height);
          setPhoto(original); setAdjust({ x: 0, y: 0, zoom: 1, cut: false, tolerance: 35 });
        } catch { if (seq === serial.current) setError('图片无法解码或尺寸过大，请选用其他图片。'); }
        finally { bitmap?.close(); }
      }
      const source = React.useMemo(() => {
        if (!photo || !cut) return photo;
        const copy = photo.cloneNode();
        copy.getContext('2d', { willReadFrequently: true }).drawImage(photo, 0, 0);
        cutBorder(copy, tolerance);
        return copy;
      }, [photo, cut, tolerance]);
      React.useLayoutEffect(() => {
        if (!source) return;
        const g = preview.current.getContext('2d');
        const scale = 256 * zoom / Math.min(source.width, source.height);
        const w = source.width * scale, h = source.height * scale;
        g.clearRect(0, 0, 256, 256);
        g.imageSmoothingQuality = 'high';
        g.drawImage(source, (256 - w) / 2 + x, (256 - h) / 2 + y, w, h);
      }, [source, x, y, zoom]);
      function update(patch) {
        setAdjust(prev => {
          const next = { ...prev, ...patch };
          const bound = (v, side) => {
            const limit = (side * 256 * next.zoom / Math.min(photo.width, photo.height) - 256) / 2;
            return Math.min(limit, Math.max(-limit, v));
          };
          return { ...next, x: bound(next.x, photo.width), y: bound(next.y, photo.height) };
        });
      }
      function apply() {
        // 实际导出的图像也切掉圆外区域，原图不离开浏览器。
        const out = document.createElement('canvas'); out.width = out.height = 256;
        const g = out.getContext('2d');
        g.beginPath(); g.arc(128, 128, 128, 0, 2 * Math.PI); g.clip();
        g.drawImage(preview.current, 0, 0);
        const data = out.toDataURL('image/webp', .89);
        if (!data.startsWith('data:image/webp;base64,') || data.length > 100000) return setError('无法生成头像，请选择其他图片。');
        onChange(data); setPhoto(null); setError('');
      }
      return h('div', { className: 'mb-photo' },
        h('div', { className: 'mb-row' }, h(BotFace, { avatar, fallback, size: 48 }),
          h('label', { className: 'mb-upload' }, '选取图片', h('input', { type: 'file', accept: 'image/png,image/jpeg,image/webp', onChange: choose })),
          btn('使用默认头像', () => { ++serial.current; setPhoto(null); onChange('default'); setError(''); })),
        error && h('p', { role: 'alert' }, error),
        photo && h('div', { className: 'mb-crop' },
          h('div', { className: 'mb-circle' }, h('canvas', {
            ref: preview, width: 256, height: 256, tabIndex: 0, 'aria-label': '圆形头像选区，拖动或用方向键移动',
            onPointerDown(e) {
              e.currentTarget.setPointerCapture(e.pointerId);
              drag.current = { left: e.clientX, top: e.clientY, x, y, scale: 256 / e.currentTarget.clientWidth };
            },
            onPointerMove(e) {
              const d = drag.current;
              if (d && e.currentTarget.hasPointerCapture(e.pointerId)) update({ x: d.x + (e.clientX - d.left) * d.scale, y: d.y + (e.clientY - d.top) * d.scale });
            },
            onLostPointerCapture: () => { drag.current = null; },
            onKeyDown(e) {
              const offset = { ArrowLeft: [-4,0], ArrowRight: [4,0], ArrowUp: [0,-4], ArrowDown: [0,4] }[e.key];
              if (offset) { e.preventDefault(); update({ x: x + offset[0], y: y + offset[1] }); }
            },
          })),
          h('div', { className: 'mb-stack' },
            h('small', null, '拖动图片调整圆形选区 · 仅保存裁剪结果'),
            h('label', null, `缩放 ${Math.round(zoom * 100)}%`, h('input', { type: 'range', min: 1, max: 5, step: .01, value: zoom, onChange: e => update({ zoom: +e.target.value }) })),
            h('label', { className: 'mb-row' }, h('input', { type: 'checkbox', checked: cut, onChange: e => update({ cut: e.target.checked }) }), '简单抠图 · 去除相连的纯色背景'),
            cut && h('label', null, `容差 ${tolerance}`, h('input', { type: 'range', min: 1, max: 120, value: tolerance, onChange: e => update({ tolerance: +e.target.value }) })),
            h('div', { className: 'mb-row' }, btn('使用裁剪', apply, { className: 'mb-primary' }), btn('还原位置', () => update({ x: 0, y: 0, zoom: 1 })), btn('取消裁剪', () => setPhoto(null)))
          )));
    }

    const btn = (text, onClick, props) => h('button', { type: 'button', onClick, ...props }, text);
    const bend = () => h('svg', { className: 'mb-bend', width: 10, height: 10, viewBox: '0 0 12 12', fill: 'none', 'aria-hidden': true },
      h('path', { d: 'M1.6 1.6C1.6 6.1 4 8 9.8 8M7.6 5.8 10 8l-2.4 2.2', stroke: 'currentColor', strokeWidth: 1.45, strokeLinecap: 'round', strokeLinejoin: 'round' }));
    const glyphs = {
      attach: 'M8 12.5 14.6 6a3 3 0 0 1 4.2 4.2l-8.4 8.4a5 5 0 0 1-7.1-7.1L12 2.8M7.9 12.6a1.3 1.3 0 0 0 1.8 1.8l6-6',
      time: 'M21 12a9 9 0 1 1-18 0 9 9 0 0 1 18 0M12 7v5l3.5 2',
      send: 'M12 20V4m-7 7 7-7 7 7', stop: 'M7 7h10v10H7z',
      copy: 'M10 8h9a2 2 0 0 1 2 2v9a2 2 0 0 1-2 2h-9a2 2 0 0 1-2-2v-9a2 2 0 0 1 2-2M4 16a2 2 0 0 1-1-2V5a2 2 0 0 1 2-2h9a2 2 0 0 1 2 1',
      edit: 'm4 15 11-11a3 3 0 0 1 4 4L8 19l-5 1zM13 6l4 4',
      retry: 'M4 5v6h6M4 11a8 8 0 1 1 1 5',
    };
    function iconButton(name, label, onClick, props) {
      const icon = h('svg', { width: 18, height: 18, viewBox: '0 0 24 24', 'aria-hidden': true, fill: name === 'stop' ? 'currentColor' : 'none',
        stroke: 'currentColor', strokeWidth: name === 'send' ? 2.4 : 1.8, strokeLinecap: 'round', strokeLinejoin: 'round' }, h('path', { d: glyphs[name] }));
      return btn(icon, onClick, { 'aria-label': label, title: label, ...props });
    }
    const botKey = 'local-mon-butler';
    const dateLabel = time => new Date(time).toLocaleString('zh-CN', { hour12: false, month: 'numeric', day: 'numeric', hour: '2-digit', minute: '2-digit' });
    const repeatLabels = { once: '仅一次', hourly: '每小时', daily: '每天', weekly: '每周' };
    // 从透明原图的左半边描出四瓣，镜像补齐；名片尚未返回时也不显示文字占位。
    const petals = 'M213 68 Q150 79 163 137 Q172 183 229 262 Q244 143 216 70Z M120 115 C54 185 116 222 215 269 Q177 178 123 116Z M69 201 Q53 283 133 283 H210 Q130 232 69 201Z M99 291 Q130 359 209 291Z';
    function BotFace({ avatar, fallback, size = 32 }) {
      const custom = avatar?.startsWith('data:image/webp;base64,');
      const src = custom ? avatar : fallback;
      const [failed, setFailed] = React.useState(null);
      const ready = src && failed !== src;
      return h('span', { className: `mb-face${custom && ready ? '' : ' mb-petals'}`, style: { width: size, height: size } },
        ready ? h('img', { src, alt: '', draggable: false, onError: () => setFailed(src) })
          : h('svg', { viewBox: '48 8 384 384', width: size, height: size, fill: '#c9000b', 'aria-hidden': true },
            h('path', { d: petals }), h('path', { d: petals, transform: 'translate(480 0) scale(-1 1)' })));
    }

    // 侧栏只取主管家名片。主界面单独拉取问答与设置；未打开时不轮询私人内容。
    function botStore(ctx, modules) {
      const listeners = new Set(), drafts = new Map(), requests = new Set(), pendingDrafts = new Set();
      const channels = new Map();
      function mainSession() {
        const byId = ctx.sessions.list.getSnapshot()?.byId ?? {};
        for (const id in byId) if (byId[id]?.retainedBy?.mainView > 0) return id;
      }
      async function executeUI(input) {
        const { action, sessionId, workspaceId, agentPreset, prompt, clearPreviousDraft, allowMigration, stopActivity, panelId, path, name } = input;
        const ui = ctx.uiWorkspace;
        const preset = agentPreset === undefined ? undefined : { agentPreset };
        switch (action) {
          case 'listPanels': return { activePanelId: ctx.layout.panelInfo.getSnapshot().activePanelId,
            panels: ctx.slots.entries('main').map(entry => entry.options.key).filter(Boolean) };
          case 'selectPanel': await ctx.layout.selectPanel(panelId ?? null); break;
          case 'toggleSidebar': await ctx.layout.toggleSidebar(); break;
          case 'openSession': case 'pinSession': case 'unpinSession': case 'unarchiveSession':
            await ui[action](sessionId); break;
          case 'archiveSession':
            await ui.archiveSession(sessionId, stopActivity === undefined ? undefined : { stopActivity }); break;
          case 'forkSession': return { sessionId: await ui.forkSession(sessionId, undefined, allowMigration === undefined ? undefined : { allowMigration }) };
          case 'connectWorkspace': return { sessionId: await ui.connectWorkspace(workspaceId, preset) };
          case 'openWorkspace': {
            let opened;
            await ui.openWorkspace(workspaceId, id => { opened = id; }, preset);
            return opened ? { sessionId: opened } : { ok: false, status: '未确认切换到该工作区，导航可能已被替代。' };
          }
          case 'startSession': {
            // 0.2 不传 options 才会创建全新会话；空对象也会复用空白会话。该 API 仅发起异步导航。
            const options = prompt === undefined && clearPreviousDraft === undefined ? preset : { ...preset,
              ...(prompt !== undefined && { prompt }), ...(clearPreviousDraft !== undefined && { clearPreviousDraft }) };
            await ui.startSession(workspaceId, options);
            return { status: '已发起新会话请求，尚未确认创建。' };
          }
          case 'archiveAllSessions': return { sessionIds: await ui.archiveAllSessions(workspaceId) };
          case 'editProject': await ui.editProject(workspaceId); return { status: '已请求打开工作区编辑窗口。' };
          case 'pickDirectory': return { path: await ui.pickDirectory() };
          case 'listDirectory': return ui.listDirectory(path);
          case 'createDirectory': return { path: await ui.createDirectory(path, name) };
          default: throw new Error('未知的 DSH 窗口操作。');
        }
        return { action, status: '已完成' };
      }
      let value = { badge: { name: '乐子小艺' }, saving: false, error: '' };
      let stamp = 0, badgeRequest, read, dismiss;
      function publish(patch) {
        value = { ...value, ...patch };
        for (const listener of listeners) listener();
      }
      async function post(body) {
        if (modules && !modules.enabled('butler')) throw new Error('管家已关闭。');
        const controller = new AbortController();
        requests.add(controller);
        const timer = setTimeout(() => controller.abort(), 16000);
        try {
          const r = await postJSON('api/mon-butler', body, controller.signal);
          const result = await r.json().catch(() => null);
          controller.signal.throwIfAborted();
          if (r.status === 413 && body.action === 'uiResult' && !body.error) {
            return post({ ...body, result: undefined, error: '窗口操作已执行，但返回内容过大，无法完整回传。' });
          }
          if (!r.ok || !result) throw new Error(result?.error || (r.status === 404 ? '请更新插件并完全重启 DSH。' : '无法连接管家服务。'));
          return result;
        } catch (err) {
          if (controller.signal.aborted) throw new Error('管家请求超时，请刷新核对，不要重复发送。');
          throw err;
        } finally { clearTimeout(timer); requests.delete(controller); }
      }
      // 预览随聊天挂载，发问窗口则持有通道到本轮结束。切换会话、面板或身份不会丢失回执。
      function watch({ id: botId, requestId }, listener, client) {
        let channel = channels.get(requestId);
        if (!channel) {
          const route = { botId, requestId, client };
          let timer, reply;
          const current = () => channels.get(requestId) === channel;
          const close = () => {
            if (!current()) return;
            clearTimeout(timer);
            channels.delete(requestId);
          };
          channel = { close, client, previews: new Set() };
          channels.set(requestId, channel);
          async function poll() {
            try {
              if (!reply) {
                const next = await post({ action: 'progress', ...route });
                if (!current()) return;
                if (!next.busy) { close(); void refresh(); return; }
                const { preview: text, phase, tools, lastTool, activity } = next;
                const prev = channel.latest;
                if (!prev || prev.text !== text || prev.phase !== phase || prev.tools !== tools || prev.lastTool !== lastTool ||
                    prev.activity?.revision !== activity?.revision || prev.activity?.handoff?.label !== activity?.handoff?.label) {
                  channel.latest = { id: requestId, text, phase, tools, lastTool, activity };
                  for (const show of channel.previews) show(channel.latest);
                }
                if (client && next.ui) {
                  reply = { action: 'uiResult', ...route, id: next.ui.id };
                  try { reply.result = await executeUI(next.ui.input); }
                  catch (error) { reply.error = String(error?.message || error || '窗口操作失败。'); }
                  if (!current()) return;
                }
              }
              // 结果投递中断时只重送同一回执，绝不重做窗口操作。
              if (reply) { await post(reply); reply = undefined; }
            } catch {
              if (!current()) return;
              if (!client) close();
              await refresh();
              if (value.error) close();
            }
            if (current()) timer = setTimeout(poll, document.hidden ? 1800 : 240);
          }
          timer = setTimeout(poll, 180);
        }
        if (!listener) return;
        channel.previews.add(listener);
        if (channel.latest) listener(channel.latest);
        return () => {
          channel.previews.delete(listener);
          if (!channel.client && !channel.previews.size) channel.close();
        };
      }
      function badge() {
        if (!badgeRequest) badgeRequest = post({ action: 'badge' }).then(({ name, avatar, roster, defaultAvatar }) => {
          publish({ badge: value.data?.bots[0] || { name, avatar }, roster, fallback: defaultAvatar });
        }).catch(() => { badgeRequest = undefined; });
        return badgeRequest;
      }
      async function run(body) {
        const writing = body.action !== 'state';
        if (value.saving) return;
        const turn = ++stamp;
        const submitted = drafts.get(body.botId);
        if (writing) publish({ saving: true, error: '', asking: body.action === 'ask' ? { id: body.botId, at: Date.now() } : null });
        try {
          if (body.action === 'ask' && ctx.sessions?.list) {
            body = { ...body, client: crypto.randomUUID(), targetSession: mainSession() };
          }
          const data = await post(body);
          if (turn !== stamp) return;
          if (!data.bots?.length || !data.profiles?.length) throw new Error('管家数据异常，请检查插件版本。');
          const patch = { data, badge: data.bots[0], error: '' };
          for (const old of value.data?.bots || []) {
            if (!old.source || data.bots.some(b => b.id === old.id)) continue;
            clearTimeout(edits.get(old.id)?.timer);
            edits.delete(old.id); drafts.delete(old.id);
            if (value.selected === old.id) {
              patch.selected = data.bots[0].id;
              patch.chatRequest = (value.chatRequest || 0) + 1;
            }
          }
          const target = data.bots.find(b => b.id === body.botId);
          for (const [requestId, channel] of channels) {
            if (!data.bots.some(b => b.busy && b.requestId === requestId)) channel.close();
          }
          if (body.action === 'ask' && body.client && target?.requestId) watch(target, null, body.client);
          if (body.action === 'clearHistory' && (!target?.historyId || target.historyId === body.historyId ||
              target.busy || target.error || target.messages?.length !== 0)) throw new Error('未能确认聊天记录已清空，请刷新核对。');
          if (body.action === 'deleteBot') {
            if (target) throw new Error('未能确认该身份已删除，请刷新核对。');
            drafts.delete(body.botId);
            if (value.selected === body.botId) {
              patch.selected = value.data?.bots.find(b => b.id === body.botId)?.parentId || data.bots[0].id;
              patch.chatRequest = (value.chatRequest || 0) + 1;
            }
          }
          // 发送/确认可能跨过卸载和重挂；先同步共享草稿，再通知当前挂载的聊天。
          if (submitted && drafts.get(body.botId) === submitted &&
              ((body.action === 'ask' && body.attachments) || (body.action === 'schedule' && body.fromChat))) drafts.delete(body.botId);
          for (const b of data.bots) {
            const draft = drafts.get(b.id);
            if (draft?.proposal && !b.messages.some(m => m.proposal?.id === draft.proposal.id)) delete draft.proposal;
          }
          publish(patch);
          return data;
        } catch (e) {
          if (turn === stamp) publish({ error: e.message || '请求失败，请刷新。' });
        } finally { if (writing && turn === stamp) publish({ saving: false, asking: null }); }
      }
      // 防抖与写入队列归共享 store 所有。切页不丢草稿，同一请求在途时仍可输入。
      const edits = new Map();
      function queueSave(id, ms) {
        const item = edits.get(id);
        clearTimeout(item.timer);
        item.timer = setTimeout(() => void flushEdit(id), ms);
      }
      async function flushEdit(id) {
        const item = edits.get(id);
        if (!item || item.failed || item.writing || !item.fields.name.trim()) return;
        if (value.saving) { queueSave(id, 120); return; }
        clearTimeout(item.timer);
        item.writing = true;
        const sent = item.fields;
        const result = await run({ action: 'settings', botId: id, ...sent });
        item.writing = false;
        if (!result) {
          item.failed = value.error || '未能保存，请刷新核对。';
        } else {
          const saved = result.profiles.find(p => p.id === item.profileId);
          // 同组其他身份若也有本地修改，只合并本窗口已确认的更新，不覆盖外部更新。
          for (const other of edits.values()) {
            if (other.profileId !== item.profileId || other.fields.profileVersion !== sent.profileVersion) continue;
            if (other === item && sent === item.fields) { edits.delete(id); continue; }
            const base = settingFields(result.bots.find(b => b.id === other.id), saved);
            const changes = Object.fromEntries(Object.entries(other.fields).filter(([k, v]) => v !== (other === item ? sent : other.base)[k]));
            other.base = base; other.fields = { ...base, ...changes };
          }
          if (edits.has(id)) queueSave(id, 120);
        }
        publish({});
      }
      function modify(bot, profile, patch) {
        let item = edits.get(bot.id);
        if (!item) {
          const base = settingFields(bot, profile);
          item = { id: bot.id, profileId: profile.id, base, fields: base };
          edits.set(bot.id, item);
        }
        item.fields = { ...item.fields, ...patch };
        item.failed = '';
        publish({});
        if ('modelId' in patch || 'avatar' in patch) void flushEdit(bot.id);
        else queueSave(bot.id, 450);
      }
      function discard(id) {
        const item = edits.get(id);
        if (item?.writing) return;
        clearTimeout(item?.timer); edits.delete(id); publish({ error: '' }); void refresh(true);
      }
      function refresh(reload = false) {
        if (!value.fallback) void badge();
        return read ??= run({ action: 'state', reload }).finally(() => { read = undefined; });
      }
      // 侧栏插槽位于宿主按钮的 aria-hidden 子节点内。操作层直接挂在 body，避免嵌套按钮、裁剪或误触导航。
      function guard(target, action) {
        if (value.saving) return '正在保存，请稍后再试。';
        const { data } = value, b = data?.bots.find(b => b.id === target.id);
        const p = data?.profiles.find(p => p.id === b?.profileId);
        if (!b || !p || !b.historyId || b.historyId !== target.historyId || b.name !== target.name || p.version !== target.profileVersion)
          return '对话或设置已变化，请刷新后重新确认。';
        if (b.busy) return '正在回答，请先停止或等本轮回答结束。';
        if (p.summarizing) return '本组正在整理记忆，请稍后再试。';
        if (edits.has(b.id)) return '当前身份有尚未保存的设置，请先处理。';
        if (action === 'clearHistory') return b.messages.length || b.error ? '' : '当前对话没有可清空的记录。';
        if (b === data.bots[0]) return '不能删除主管家。';
        if (data.bots.some(other => other.parentId === b.id)) return '请先单独处理该分管家下的助手，不会连带删除。';
        if (data.tasks.some(t => t.botId === b.id)) return '该身份还有定时任务，请先在「定时」中移除。';
        const draft = drafts.get(b.id);
        if (draft?.text || draft?.files?.length || draft?.task || [...pendingDrafts].some(d => d.id === b.id))
          return '该身份有未保存的草稿或附件，请先发送、保存或取消。';
        return '';
      }
      async function manage(item, action) {
        dismiss?.();
        const remove = action === 'deleteBot';
        const title = remove ? item.parentId ? '删除助手' : '删除分管家' : '清空聊天记录';
        const dialog = botElement('dialog', 'mb-app mb-confirm');
        dialog.setAttribute('aria-label', title + ' · ' + item.name);
        const notice = botElement('p', '', '正在核对对话…');
        notice.setAttribute('role', 'alert');
        const buttons = botElement('div', 'mb-row');
        const cancel = botElement('button', '', '取消'), submit = botElement('button', 'mb-danger', remove ? '确认删除' : '确认清空');
        cancel.autofocus = true;
        submit.disabled = true;
        buttons.append(cancel, submit);
        const detail = remove ? item.parentId ? '仅删除这个助手及其设置和聊天记录，保留同组共享记忆、所属管家和其他助手。'
          : '仅删除这个分管家及其设置、独立记忆和聊天记录，不会删除其他身份。'
          : '仅清空当前对话的聊天记录，保留其他对话、已有记忆、定时任务、设置和未发送的草稿。';
        dialog.append(botElement('h3', '', title + ' · 「' + item.name + '」'), botElement('p', '', detail + '此操作不可撤销。'), notice, buttons);
        let submitting = false;
        const close = () => {
          if (dismiss === close) dismiss = undefined;
          dialog.close(); dialog.remove();
        };
        dismiss = close;
        cancel.onclick = close;
        dialog.oncancel = e => { e.preventDefault(); if (!submitting) close(); };
        document.body.append(dialog); dialog.showModal(); cancel.focus();
        // 仅有名片时，在用户主动选择操作之后才读取详情。已有快照则绑定点击时看到的版本。
        const data = value.data || await refresh();
        if (dismiss !== close) return;
        const b = data?.bots.find(b => b.id === item.id);
        const target = { id: item.id, name: item.name, historyId: item.historyId ?? b?.historyId,
          profileVersion: data?.profiles.find(p => p.id === b?.profileId)?.version };
        notice.textContent = !data && value.error || guard(target, action);
        if (notice.textContent) return;
        submit.disabled = false;
        submit.onclick = async () => {
          if (submitting || dismiss !== close || submit.disabled) return;
          notice.textContent = guard(target, action);
          submit.disabled = true;
          if (notice.textContent) return;
          submitting = cancel.disabled = true;
          const result = await run({ action, botId: target.id, historyId: target.historyId, profileVersion: target.profileVersion, confirm: true });
          if (dismiss !== close) return;
          if (result) return close();
          submitting = cancel.disabled = false;
          notice.textContent = value.error || '未能确认结果，请刷新核对。';
          cancel.focus();
        };
      }
      function menu(event, item) {
        event.preventDefault(); event.stopPropagation(); dismiss?.();
        const node = botElement('div', 'mb-app mb-popup mb-actions');
        node.setAttribute('role', 'menu'); node.setAttribute('aria-label', item.name + '的对话操作');
        node.setAttribute('popover', 'manual');
        node.append(botElement('strong', 'mb-ellipsis', item.name));
        const add = (label, action) => {
          const button = botElement('button', action === 'deleteBot' ? 'mb-danger' : '', label);
          button.setAttribute('role', 'menuitem');
          button.onclick = () => { if (dismiss === close) void manage(item, action); };
          node.append(button);
        };
        const outside = e => { if (!node.contains(e.target)) close(); };
        const close = () => {
          if (dismiss === close) dismiss = undefined;
          unbind();
          node.remove();
        };
        dismiss = close;
        add('清空聊天记录', 'clearHistory');
        if (item.id !== (value.data?.bots || value.roster)?.[0]?.id) add(item.parentId ? '删除助手' : '删除分管家', 'deleteBot');
        node.onkeydown = e => {
          if (e.key === 'Escape') { e.preventDefault(); e.stopPropagation(); return close(); }
          if (!['ArrowUp', 'ArrowDown'].includes(e.key)) return;
          e.preventDefault(); e.stopPropagation();
          const items = [...node.querySelectorAll('button')];
          items[(items.indexOf(e.target) + (e.key === 'ArrowDown' ? 1 : -1) + items.length) % items.length].focus();
        };
        document.body.append(node); node.showPopover?.();
        positionMenu(node, event.clientX, event.clientY);
        node.querySelector('button').focus({ preventScroll: true });
        const unbind = onEvents([document, ['pointerdown', 'focusin'], outside, true], [window, ['resize', 'blur'], close]);
      }
      function stop() {
        stamp++;
        dismiss?.(); pendingDrafts.clear();
        for (const channel of channels.values()) channel.close();
        for (const controller of requests) controller.abort();
        for (const item of edits.values()) clearTimeout(item.timer);
        edits.clear();
        badgeRequest = read = undefined;
        value = { badge: { name: '乐子小艺' }, saving: false, error: '' };
        for (const listener of listeners) listener();
      }
      return { drafts, edits, modify, flushEdit, discard, post, watch, stop, menu, manage, getSnapshot: () => value, subscribe(fn) { listeners.add(fn); return () => listeners.delete(fn); },
        protect(id) { const entry = { id }; pendingDrafts.add(entry); return () => pendingDrafts.delete(entry); },
        async startDiy({ provider, model }) {
          const result = await post({ action: 'diyStart', provider, model, currentSession: mainSession() });
          if (!result.sessionId) throw new Error('未取得新会话编号。');
          await ctx.uiWorkspace.openSession(result.sessionId);
        },
        async openSource(sessionId, displayTitle) {
          if (value.saving) return;
          dismiss?.();
          const ticket = {};
          publish({ opening: ticket });
          const result = run({ action: 'sessionAssistant', sessionId, displayTitle });
          ctx.layout.selectPanel(botKey);
          const data = await result;
          if (value.opening !== ticket) return;
          const b = data?.bots.find(b => b.source?.id === sessionId && b.parentId === data.bots[0].id);
          if (!b) return publish({ opening: null, error: value.error || '无法打开会话助手，请更新插件并完全重启 DSH。' });
          publish({ opening: null, selected: b.id, chatRequest: (value.chatRequest || 0) + 1 });
        },
        select(id, open = false) {
          dismiss?.();
          publish({ opening: null, selected: id, chatRequest: open ? (value.chatRequest || 0) + 1 : value.chatRequest });
          if (open) ctx.layout.selectPanel(botKey);
        },
        badge, run, refresh, back: () => { dismiss?.(); ctx.layout.selectPanel(null); } };
    }
    function botElement(tag, className, text = '') {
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

    const grouped = bots => {
      const groups = Map.groupBy(bots, b => b.parentId || null);
      return (groups.get(null) || []).flatMap(b => [b, ...(groups.get(b.id) || [])]);
    };
    function BotEntry({ store, size, active }) {
      const { badge, roster, data, selected, fallback } = React.useSyncExternalStore(store.subscribe, store.getSnapshot);
      React.useEffect(() => { void store.badge(); }, [store]);
      const wide = size !== 18, items = data?.bots || roster || [];
      const open = id => event => {
        event.stopPropagation(); event.preventDefault(); store.select(id, true);
      };
      // 插槽本身在原生导航按钮内，不嵌套 button；键盘用户也可在面板的身份菜单切换。
      return h('span', { className: 'mb-seat' + (wide ? ' mb-wide' : '') },
        h('style', null, botStyle),
        h('span', { className: 'mb-brand', title: badge.name + ' · Bot 管家', onClick: wide ? open(items[0]?.id) : undefined,
          onContextMenu: items[0] && (e => store.menu(e, items[0])) },
          wide && h('span', { className: 'mb-seat-title' }, 'Bot管家'),
          h(BotFace, { avatar: badge.avatar, fallback, size: wide ? 40 : 28 }),
          wide && h('span', { className: 'mb-seat-name' }, badge.name)),
        wide && h('span', { className: 'mb-channels' }, ...grouped(items).map(b =>
          h('span', { key: b.id, className: 'mb-channel' + (b.parentId ? ' mb-child' : ''), title: b.name + ' · 左键打开 · 右键管理',
            'data-current': !!active && b.id === (selected || items[0]?.id), onClick: open(b.id), onContextMenu: e => store.menu(e, b) },
            b.parentId && bend(),
            h('span', { className: 'mb-bar' }, h('span', { className: 'mb-dot' + (b.busy ? ' mb-working' : '') }),
              h('span', { className: 'mb-ellipsis' }, b.name))))));
    }

    // DSH 的菜单材质配合顶层弹出层：不使用系统 select，不会被聊天区或设置区裁剪。
    function MenuChoice({ label, options, value, onChange, placeholder = '请选择', disabled, compact }) {
      const anchor = React.useRef(null), list = React.useRef(null), id = React.useId();
      const index = options.findIndex(o => o.id === value);
      const [cursor, setCursor] = React.useState(-1);
      const open = cursor >= 0;
      const close = () => setCursor(-1);
      const pick = item => { if (!item) return; close(); onChange(item.id); anchor.current?.focus(); };
      React.useLayoutEffect(() => {
        if (!open) return;
        const root = list.current;
        root.showPopover?.();
        const align = () => {
          const r = anchor.current.getBoundingClientRect();
          const width = Math.min(innerWidth - 20, Math.max(r.width, 220));
          const up = innerHeight - r.bottom < 228 && r.top > innerHeight - r.bottom;
          Object.assign(root.style, { width: width + 'px', left: Math.max(10, Math.min(r.left, innerWidth - width - 10)) + 'px',
            top: up ? 'auto' : r.bottom + 5 + 'px', bottom: up ? innerHeight - r.top + 5 + 'px' : 'auto',
            maxHeight: Math.max(65, Math.min(320, (up ? r.top : innerHeight - r.bottom) - 15)) + 'px' });
        };
        const outside = e => { if (!root.contains(e.target) && !anchor.current?.contains(e.target)) close(); };
        align();
        return onEvents([window, ['resize'], align], [document, ['scroll'], align, true], [document, ['pointerdown','focusin'], outside, true]);
      }, [open]);
      React.useLayoutEffect(() => {
        if (open) list.current?.querySelector('[data-current=true]')?.scrollIntoView({ block: 'nearest' });
      }, [cursor]);
      return h('div', { className: 'mb-choice' + (compact ? ' mb-compact' : '') },
        h('button', { type: 'button', role: 'combobox', ref: anchor, 'aria-label': label, 'aria-controls': open ? id : undefined,
          'aria-expanded': open, 'aria-haspopup': 'listbox', 'aria-activedescendant': open ? `${id}-${cursor}` : undefined,
          disabled: disabled || !options.length, title: options[index]?.label || placeholder,
          'aria-description': options[index]?.shortLabel ? options[index].label : undefined,
          onContextMenu: options[index]?.menu && (e => { close(); options[index].menu(e); }),
          onClick: () => open ? close() : setCursor(Math.max(index, 0)),
          onKeyDown(e) {
            if (!['ArrowUp', 'ArrowDown', 'Home', 'End', 'Escape', 'Enter', ' '].includes(e.key)) { if (e.key === 'Tab') close(); return; }
            e.preventDefault(); e.stopPropagation();
            if (e.key === 'Escape') return close();
            if (!open) return setCursor(Math.max(0, index));
            if (e.key === 'Enter' || e.key === ' ') return pick(options[cursor]);
            const n = options.length;
            setCursor(e.key === 'Home' ? 0 : e.key === 'End' ? n - 1 : (cursor + (e.key === 'ArrowDown' ? 1 : n - 1)) % n);
          } }, h('span', { className: 'mb-ellipsis', style: options[index]?.shortLabel ? {
            whiteSpace: 'normal', textWrap: 'balance', lineHeight: 1.2, display: '-webkit-box', WebkitBoxOrient: 'vertical', WebkitLineClamp: 2,
          } : undefined }, options[index]?.shortLabel || options[index]?.label || placeholder),
          h('svg', { width: 14, height: 14, viewBox: '0 0 16 16', fill: 'none', 'aria-hidden': true },
            h('path', { d: 'm4 6 4 4 4-4', stroke: 'currentColor', strokeWidth: 1.6, strokeLinecap: 'round', strokeLinejoin: 'round' }))),
        open && h('div', { ref: list, id, popover: 'manual', role: 'listbox', 'aria-label': label, className: 'mb-popup' },
          h(uiPrimitives().MenuSurface || 'div', { className: 'mb-menu' }, ...options.map((item, i) => h('div', {
            key: item.id, id: `${id}-${i}`, role: 'option', 'aria-selected': value === item.id, 'data-current': cursor === i,
            ...(item.shortLabel && { title: item.label, 'aria-label': item.label }),
            onContextMenu: item.menu && (e => { close(); item.menu(e); }),
            onPointerMove: () => setCursor(i), onMouseDown: e => e.preventDefault(), onClick: () => pick(item),
          }, h('span', null, item.child && bend(), item.shortLabel || item.label), value === item.id && h('svg', { className: 'mb-check', width: 15, height: 15, viewBox: '0 0 16 16', fill: 'none', 'aria-hidden': true },
             h('path', { d: 'M3 8.2 6.4 11.1 13 4.8', stroke: 'currentColor', strokeWidth: 1.8, strokeLinecap: 'round', strokeLinejoin: 'round' })))))));
    }
    // 只投影展示名。目录给出的 ID 仍用于选中、保存与调用，label 供悬停和读屏。
    const modelChoices = ({ models }) => {
      if (choiceCache.has(models)) return choiceCache.get(models);
      const groups = new Map(), suffixes = new Map();
      const options = models.map(m => {
        const name = modelName(m);
        const suffix = name.match(modelSuffix);
        const shortLabel = suffix ? (suffix[1] ? 'freeslow' : 'free') : name;
        const label = [m.label, m.displayHint, m.vision && '识图'].filter(Boolean).join(' · ');
        const item = { ...m, label, shortLabel: !suffix && name === m.label && m.vision ? `${name} · 识图` : shortLabel };
        if (suffix) {
          const stem = name.slice(0, suffix.index).replace(/[\s:/(._-]+$/, '');
          if (!suffixes.has(shortLabel)) suffixes.set(shortLabel, []);
          suffixes.get(shortLabel).push({ item, stem });
        }
        return item;
      });
      // 独占的 free / freeslow 沿用原简称。重名先补回真实型号，仍相同才用稳定序号，不拼回渠道。
      for (const [suffix, rows] of suffixes) if (rows.length > 1) {
        for (const { item, stem } of rows) item.shortLabel = stem ? `${stem} ${suffix}` : suffix;
      }
      for (const item of options) {
        const key = item.shortLabel.toLowerCase();
        if (!groups.has(key)) groups.set(key, []);
        groups.get(key).push(item);
      }
      for (const rows of groups.values()) if (rows.length > 1) {
        rows.sort((a, b) => a.id < b.id ? -1 : 1);
        rows.forEach((item, i) => { item.shortLabel += ' · ' + (i + 1); });
      }
      choiceCache.set(models, options);
      return options;
    };
    const choiceCache = new WeakMap(); // 同一快照输入消息时不反复解析目录；刷新时换新数组。
    const modelSuffix = /(?<![a-z])free(?:[\s._-]*(slow))?[\s)\]）】]*$/i;
    const deepSeek = /(?:^|[^a-z0-9])deep[\s._-]*seek(?=$|[^a-z0-9]|[rv]\d|(?:chat|reasoner|flash|pro|free(?:slow)?|coder|math)(?![a-z0-9]))/i;
    const variant = /^(?:[rv]\d|(?:\d{4,8}|\d+(?:\.\d+)?[bk]|chat|reasoner|flash|pro|free(?:slow)?|thinking|non|distill|qwen|llama|speciale|terminus|coder|math|exp|lite|base|instruct|preview)(?![a-z0-9]))/i;
    function modelName({ label, displayHint }) {
      const split = label.indexOf(' / ');
      const provider = split < 0 ? '' : label.slice(0, split).trim().toLowerCase();
      const path = (split < 0 ? label : label.slice(split + 3)).split('/').map(part => part.trim()).filter(Boolean);
      let name = path.at(-1) || label;
      // 不把任意冒号、连字符或同名品牌当渠道。路径末段仍可能是 provider:model:latest。
      if (provider && !deepSeek.test(name)) {
        const lower = name.toLowerCase();
        if (lower.startsWith(`[${provider}]`)) name = name.slice(provider.length + 2).replace(/^\s*:?\s*/, '') || name;
        else if (lower.startsWith(provider + ':') && !/^:(?:latest|stable|\d+(?:\.\d+)?[bk])$/i.test(name.slice(provider.length))) {
          name = name.slice(provider.length + 1).trim() || name;
        }
      }
      name = name.replace(/^(?:magpie[\s._:-]+)+/i, '') || name;
      // 只拼接品牌之后连续的型号段，不能把 deepseek-ai/网关/路由号 当成型号。
      const start = path.findLastIndex(part => deepSeek.test(part));
      if (start >= 0 && start < path.length - 1 && path.slice(start + 1).every(part => variant.test(part))) {
        name = [path[start].replace(/deepseek-ai$/i, 'DeepSeek'), ...path.slice(start + 1)].join(' ');
      }
      // 仅用别名补不透明路由或孤立品牌，路由自己的 free / freeslow 优先。
      const suffix = name.match(modelSuffix);
      const stem = suffix ? name.slice(0, suffix.index) : name;
      if ((!deepSeek.test(stem) || /deep[\s._-]*seek[\s._:-]*$/i.test(stem)) && /^deepseek(?=[\s._-]|[rv]\d|chat|reasoner|flash|pro|coder|math)/i.test(displayHint || '')) {
        name = suffix ? displayHint.replace(modelSuffix, '') + ' ' + suffix[0] : displayHint;
      }
      const brand = deepSeek.exec(name);
      if (!brand) return name || label;
      const tail = name.slice(brand.index + brand[0].length);
      if (name === label && brand.index === 0 && !deepSeek.test(tail)) return name;
      const words = tail.replace(/deep[\s._-]*seek/gi, ' ').replace(/([rv]\d+)_(\d{1,2})(?![a-z0-9])/gi, '$1.$2')
        .match(/[rv]\d+(?:\.\d+)*|[\p{L}\p{N}]+(?:\.\d+)*/giu) || [];
      const parts = new Set(['DeepSeek']);
      for (const word of words) {
        if (/^(?:[rv]\d|\d+(?:\.\d+)?[bk]$)/i.test(word)) parts.add(word.toUpperCase());
        else if (/^(?:chat|reasoner|flash|pro|thinking|non|distill|qwen|llama|speciale|terminus|coder|math|exp|lite|base|instruct|preview)$/i.test(word))
          parts.add(word[0].toUpperCase() + word.slice(1).toLowerCase());
        else parts.add(word);
      }
      return [...parts].join(' ');
    }
    const cycles = Object.entries(repeatLabels).map(([id, label]) => ({ id, label }));
    function Setup({ bot, data, profile, store, fallback, saving }) {
      const options = modelChoices(data);
      return h('div', { className: 'mb-onboard mb-stack mb-card' }, h(BotFace, { avatar: bot.avatar, fallback, size: 58 }),
        h('h2', null, bot.source ? '为主管家选择模型' : bot.modelId ? '请重新选择模型' : '先为' + bot.name + '选择模型'),
        h('p', null, bot.source ? '此会话助手和其他会话助手都跟随主管家，选择后一起生效。' : bot.modelId ? '原模型已不可用或已被禁用。聊天记录、记忆和任务仍保留。' : '普通管家和手动新建的助手单独选模型，不跟随 DSH 默认设置。'),
        h(MenuChoice, { label: '管家模型', value: '', options, disabled: saving, placeholder: options.length ? '选择管家模型' : '暂无可用模型',
          onChange: modelId => store.modify(bot.source ? data.bots[0] : bot, profile, { modelId }) }),
        h('small', null, options.length ? '选择后自动保存。带「识图」标记的模型可以接收图片。' : '请先在 DSH 配置可用的模型提供方，再点上方「刷新」。'),
        h('small', null, '6.3 Astra 和 gemini-4-neon-high 不能用于管家。'),
        !!(bot.messages.length || bot.error) && h(HistoryTools, { bot, profile, store, pending: saving || store.edits.has(bot.id) }));
    }

    function NewBot({ bot, owner, store, data, saving, created, cancel }) {
      const [kind, setKind] = React.useState('shared');
      const [parentId, setParent] = React.useState(owner.id);
      const [name, setName] = React.useState('');
      useBotDraft(store, bot.id, !!name);
      useBotDraft(store, parentId, kind === 'shared');
      async function add() {
        const next = await store.run({ action: 'create', name: name.trim(), avatar: 'default', kind,
          ...(kind === 'shared' && { parentId }) });
        if (next) created(next.bots.at(-1).id);
      }
      return h('div', { className: 'mb-stack mb-card' }, h('h3', null, '新建对话身份'),
        h('div', { className: 'mb-row' }, btn('共用助手', () => setKind('shared'), { 'aria-pressed': kind === 'shared' }),
          btn('独立分管家', () => setKind('independent'), { 'aria-pressed': kind === 'independent' })),
        kind === 'shared' ? h(React.Fragment, null,
          h(MenuChoice, { label: '所属管家', options: data.bots.filter(b => !b.parentId).map(b => ({ id: b.id, label: b.name })),
            value: parentId, onChange: setParent }),
          h('small', null, '聊天、模型和任务独立。与所属管家及同组助手共用 Soul、经验和琐事。'))
          : h('small', null, '使用全新的 Soul 和记忆，不继承其他管家内容。也可以创建自己的助手。'),
        h('label', null, '名字', h('input', { type: 'text', placeholder: kind === 'shared' ? '例如：快捷键助手' : '例如：开发管家', value: name, maxLength: 32, onChange: e => setName(e.target.value) })),
        h('div', { className: 'mb-row' }, btn('创建', add, { className: 'mb-primary', disabled: saving || !name.trim() }), btn('取消', cancel, { disabled: saving })));
    }

    function diyIcon(name, size = 18) {
      const paths = {
        wand: 'M3 18.5 14 7.5l2.5 2.5-11 11a1.77 1.77 0 0 1-2.5-2.5ZM11 10.5l2.5 2.5M6 2v6M3 5h6M19 13v6m-3-3h6M19.5 1.5v4m-2-2h4',
        close: 'M6 6l12 12M6 18 18 6', search: 'M18 10.5a7.5 7.5 0 1 1-15 0 7.5 7.5 0 0 1 15 0ZM16 16l5 5',
        arrow: 'M5 12h14m-6-6 6 6-6 6', camera: 'M5 4h14q2 0 2 2v12q0 2-2 2H5q-2 0-2-2V6q0-2 2-2ZM3 17l5-5 4 4 3-3 6 6M16 8.5a1 1 0 1 1-2 0 1 1 0 0 1 2 0Z',
      };
      return h('svg', { width: size, height: size, viewBox: '0 0 24 24', fill: 'none', stroke: 'currentColor',
        strokeWidth: 1.85, strokeLinecap: 'round', strokeLinejoin: 'round', 'aria-hidden': true }, h('path', { d: paths[name] }));
    }
    function DiyPicker({ store, close }) {
      const modal = React.useRef(null), search = React.useRef(null), choices = React.useRef(null), locked = React.useRef(false);
      const [models, setModels] = React.useState(null), [query, setQuery] = React.useState('');
      const [cursor, setCursor] = React.useState(0), [launching, setLaunching] = React.useState(null);
      const [error, setError] = React.useState(''), [revision, reload] = React.useState(0);
      const id = React.useId();
      React.useLayoutEffect(() => {
        const dialog = modal.current;
        dialog.showModal(); search.current.focus();
        return () => dialog.close();
      }, []);
      React.useEffect(() => {
        let live = true;
        setError(''); setModels(null); setCursor(0);
        store.post({ action: 'diyModels' }).then(result => {
          if (live) setModels(result.models);
        }).catch(err => { if (live) { setModels([]); setError(err.message); } });
        return () => { live = false; };
      }, [store, revision]);
      const words = query.toLowerCase().trim().split(/\s+/);
      const rows = (models || []).filter(m => {
        const haystack = `${m.name} ${m.provider} ${m.model}`.toLowerCase();
        return words.every(word => haystack.includes(word));
      });
      React.useLayoutEffect(() => {
        choices.current?.children[cursor]?.scrollIntoView({ block: 'nearest' });
      }, [cursor, query, models]);
      async function start(item) {
        if (!item || locked.current) return;
        locked.current = true; setLaunching(item); setError('');
        try { await store.startDiy(item); close(); }
        catch (err) {
          locked.current = false; setLaunching(null); setError(err.message || '无法开启新会话。');
          search.current?.focus();
        }
      }
      function keys(e) {
        if (e.nativeEvent.isComposing || e.keyCode === 229 || !rows.length || locked.current) return;
        if (e.key === 'Enter') { e.preventDefault(); void start(rows[cursor]); return; }
        if (!['ArrowDown', 'ArrowUp'].includes(e.key)) return;
        e.preventDefault();
        setCursor(i => (i + (e.key === 'ArrowDown' ? 1 : -1) + rows.length) % rows.length);
      }
      return h('dialog', { ref: modal, className: 'mb-diy', 'aria-labelledby': id + '-title',
        onCancel(e) { e.preventDefault(); if (!locked.current) close(); },
        onClick(e) { if (e.target === modal.current && !locked.current) close(); } },
        h('div', { className: 'mb-diy-sheet', style: { height: 202 + Math.max(2, Math.min(models?.length ?? 4, 7)) * 62 } },
          h('div', { className: 'mb-diy-top' },
            h('span', { className: 'mb-diy-mark' }, diyIcon('wand', 25)),
            h('div', null, h('h2', { id: id + '-title' }, '选择会话模型'), h('p', null, '选好就开聊，插件信息会自动带到新会话。')),
            btn(diyIcon('close', 16), close, { className: 'mb-diy-x', 'aria-label': '关闭', disabled: !!launching })),
          h('div', { className: 'mb-diy-search' }, diyIcon('search'),
            h('input', { ref: search, type: 'search', value: query, placeholder: '搜索模型或提供商', 'aria-label': '搜索模型或提供商',
              role: 'combobox', 'aria-controls': id, 'aria-expanded': !!rows.length, 'aria-autocomplete': 'list', autoComplete: 'off',
              'aria-activedescendant': rows[cursor] ? id + '-' + cursor : undefined, readOnly: !!launching, spellCheck: false,
              onKeyDown: keys, onChange(e) { setQuery(e.target.value); setCursor(0); } })),
          error && h('p', { role: 'alert', className: 'mb-diy-error' }, error),
          !rows.length && h('div', { className: 'mb-diy-empty', role: 'status' },
            !models ? h(React.Fragment, null, h('i', { className: 'mb-diy-spin' }), '正在读取会话模型…') :
              models.length ? '没有匹配的模型，试试其他关键词。' : h(React.Fragment, null, !error && '暂无可用的会话模型',
                btn('重新加载', () => reload(v => v + 1), { className: 'mb-light' }))),
          h('div', { ref: choices, id, role: 'listbox', 'aria-label': '会话模型', className: 'mb-diy-list', 'aria-busy': !!launching },
            ...rows.map((m, i) => {
              const active = launching ? launching === m : cursor === i;
              const hue = [...m.name].reduce((n, c) => (n * 31 + c.charCodeAt(0)) % 360, 0);
              const detail = m.name === m.model ? m.provider : `${m.provider} · ${m.model}`;
              return h('button', { key: JSON.stringify([m.provider, m.model]), id: id + '-' + i, type: 'button', role: 'option', tabIndex: -1,
                className: 'mb-diy-option', 'aria-selected': active, title: `${m.name} · ${detail}`, disabled: !!launching,
                onMouseMove: () => { if (!locked.current) setCursor(i); }, onMouseDown: e => e.preventDefault(), onClick: () => void start(m) },
                h('span', { className: 'mb-diy-glyph', 'aria-hidden': true, style: { '--tone': hue } },
                  h('svg', { width: 24, height: 24, viewBox: '0 0 24 24', fill: 'none', stroke: 'currentColor', strokeWidth: 1.55 },
                    ...[0, 60, 120].map(a => h('ellipse', { key: a, cx: 12, cy: 12, rx: 9.6, ry: 4.7, transform: `rotate(${a} 12 12)` })))),
                h('span', { className: 'mb-diy-name' }, h('strong', { className: 'mb-ellipsis' }, m.name), h('small', { className: 'mb-ellipsis' }, detail)),
                m.vision && h('span', { className: 'mb-diy-vision', title: '支持图片', 'aria-label': '支持图片' }, diyIcon('camera', 16)),
                m.isDefault && h('span', { className: 'mb-diy-default' }, '默认'),
                launching === m ? h('i', { className: 'mb-diy-spin' }) : h('span', { className: 'mb-diy-arrow' }, diyIcon('arrow', 17)));
            })),
          h('div', { className: 'mb-diy-foot' },
            h('span', { role: 'status' }, launching ? '正在新建会话并发送简介…' : models ? `${rows.length} 个模型` : 'DIY 插件'),
            !launching && h('span', { 'aria-hidden': true }, h('kbd', null, '↑'), h('kbd', null, '↓'), ' 选择　', h('kbd', null, '↵'), ' 开始'))));
    }

    function BotPanel({ store, settingsOnly = false, renderFactorySlot }) {
      const { data, saving, error, fallback, selected, chatRequest } = React.useSyncExternalStore(store.subscribe, store.getSnapshot);
      const [tab, switchTab] = React.useState(settingsOnly ? '设置' : '对话');
      const [adding, setAdding] = React.useState(false), [diy, setDiy] = React.useState(false);
      const busy = data?.bots.some(b => b.busy || b.activities?.some(a => a?.handoff?.pending)) || data?.profiles.some(p => p.summarizing);
      const nextAt = data?.tasks.reduce((m, t) => t.error && t.repeat === 'once' ? m : Math.min(m, t.at), Infinity);
      React.useEffect(() => {
        const refresh = () => { if (!document.hidden) void store.refresh(); };
        void store.refresh();
        return onReturn(refresh);
      }, [store, selected]);
      React.useEffect(() => {
        if (error || saving || (!busy && !Number.isFinite(nextAt))) return;
        const delay = busy ? 3800 : Math.min(2147483647, Math.max(1600, nextAt - Date.now() + 600));
        const timer = setTimeout(() => { void store.refresh(); }, delay);
        return () => clearTimeout(timer);
      }, [store, busy, data, error, saving, nextAt]);
      const bot = data?.bots.find(b => b.id === selected) ?? data?.bots[0];
      const owner = bot?.parentId ? data.bots.find(b => b.id === bot.parentId) : bot;
      const profile = data?.profiles.find(p => p.id === bot.profileId);
      const choose = id => { store.select(id); setAdding(false); };
      React.useEffect(() => { if (!settingsOnly && chatRequest) { setAdding(false); switchTab('对话'); } }, [chatRequest, settingsOnly]);
      const ready = !!bot && data.models.some(m => m.id === bot.modelId);
      const props = { data, bot, owner, profile, saving, store, fallback, renderFactorySlot, key: bot?.id };
      React.useEffect(() => () => { if (bot?.id) void store.flushEdit(bot.id); }, [store, bot?.id, tab]);
      return h('section', { className: `mb-app ${settingsOnly ? 'mb-inline' : 'mb-full'}`, 'aria-label': 'Bot 管家' },
        h('style', null, botStyle),
        diy && h(DiyPicker, { store, close: () => setDiy(false) }),
        h('header', { className: 'mb-row mb-head' },
          !settingsOnly && btn('‹ 返回会话', store.back, { className: 'mb-light' }),
          h('strong', null, 'Bot 管家'), h('span', { className: 'mb-spacer' }),
          !settingsOnly && btn(h(React.Fragment, null, diyIcon('wand', 16), 'DIY插件'), () => setDiy(true),
            { className: 'mb-diy-open', 'aria-haspopup': 'dialog', 'aria-expanded': diy }),
          btn('刷新', () => { void store.refresh(true); }, { disabled: saving }),
          btn('＋ 新建', () => setAdding(!adding), { disabled: !ready || saving || data.bots.length >= 16, 'aria-expanded': adding })),
        error && h('p', { role: 'alert' }, error),
        store.getSnapshot().opening ? h('p', { role: 'status' }, '正在连接会话助手…') :
        !data ? !error && h('p', { role: 'status' }, '正在连接管家…') : h(React.Fragment, null,
          h('div', { className: 'mb-row mb-nav' }, h(BotFace, { avatar: bot.avatar, fallback, size: 38 }),
            h(MenuChoice, { label: '切换管家或助手', value: bot.id, compact: true, onChange: choose,
              options: grouped(data.bots).map(b => ({ id: b.id, child: !!b.parentId, menu: e => store.menu(e, b), label: b.name + (b.busy ? ' · 回答中' : '') })) }),
            h('span', { className: 'mb-spacer' }),
            h('div', { className: 'mb-tabs' }, ...(settingsOnly ? ['设置', '定时'] : ['对话', '定时', '设置']).map(label => btn(label, () => { setAdding(false); switchTab(label); },
              { key: label, disabled: !ready, 'aria-pressed': ready && !adding && tab === label })))),
          !ready ? h(Setup, props) : adding ? h(NewBot, { ...props, created: id => { choose(id); switchTab(settingsOnly ? '设置' : '对话'); }, cancel: () => setAdding(false) })
            : tab === '对话' ? h(BotChat, props) : h('div', { className: 'mb-scroll' },
              tab === '定时' ? h(BotSchedule, props) : h(BotSettings, props))));
    }

    // Office 只在选择附件的浏览器中读正文；不运行宏、公式、外链，也不向磁盘解包。
    async function officeText(bytes, kind) {
      const bad = () => { throw new Error('文档损坏、已加密或过大，请改为文本或截图。'); };
      const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
      const u16 = n => view.getUint16(n, true), u32 = n => view.getUint32(n, true);
      const decoder = new TextDecoder('utf-8', { fatal: true });
      let end = bytes.length - 22;
      while (end >= Math.max(0, bytes.length - 65557) && u32(end) !== 0x06054b50) end--;
      if (end < 0 || u32(end) !== 0x06054b50 || u16(end + 10) > 2048) bad();
      let offset = u32(end + 16), total = 0;
      const parts = [];
      const match = { docx: /^word\/document\.xml$/, pptx: /^ppt\/slides\/slide\d+\.xml$/,
        xlsx: /^xl\/(sharedStrings|worksheets\/sheet\d+)\.xml$/ }[kind];
      for (let i = 0; i < u16(end + 10); i++) {
        if (u32(offset) !== 0x02014b50) bad();
        const nameLength = u16(offset + 28);
        const path = decoder.decode(bytes.subarray(offset + 46, offset + 46 + nameLength));
        if (match.test(path)) {
          const start = u32(offset + 42), method = u16(offset + 10), length = u32(offset + 24);
          if (u32(start) !== 0x04034b50 || (u16(offset + 8) & 1) || ![0,8].includes(method) || (total += length) > 5000000) bad();
          const pos = start + 30 + u16(start + 26) + u16(start + 28);
          parts.push({ path, method, length, raw: bytes.subarray(pos, pos + u32(offset + 20)) });
        }
        offset += 46 + nameLength + u16(offset + 30) + u16(offset + 32);
      }
      if (!parts.length || parts.length > 150) bad();
      const nodes = (node, tag) => Array.from(node.getElementsByTagNameNS('*', tag));
      const text = node => nodes(node, 't').map(x => x.textContent).join('');
      const result = []; let shared = [], chars = 0;
      for (const { path, method, length, raw } of parts.sort((a, b) => a.path.localeCompare(b.path, 'en', { numeric: true }))) {
        let xml = raw;
        if (method) {
          xml = new Uint8Array(length); let used = 0;
          const reader = new Blob([raw]).stream().pipeThrough(new DecompressionStream('deflate-raw')).getReader();
          try {
            for (;;) {
              const { done, value } = await reader.read();
              if (done) break;
              if (used + value.length > length) bad();
              xml.set(value, used); used += value.length;
            }
          } finally { await reader.cancel(); }
          if (used !== length) bad();
        }
        if (xml.length !== length) bad();
        const source = decoder.decode(xml);
        if (/<!DOCTYPE|<!ENTITY/i.test(source)) bad();
        const doc = new DOMParser().parseFromString(source, 'application/xml');
        if (nodes(doc, 'parsererror').length) bad();
        if (path.includes('sharedStrings')) { shared = nodes(doc, 'si').map(text); continue; }
        if (kind !== 'docx') result.push('[' + path.split('/').at(-1).replace('.xml','') + ']');
        for (const node of nodes(doc, kind === 'xlsx' ? 'row' : 'p')) {
          const line = kind !== 'xlsx' ? text(node) : nodes(node, 'c').map(c => {
            const value = nodes(c, 'v')[0]?.textContent ?? text(c);
            const label = c.getAttribute('r') || '';
            const cell = c.getAttribute('t') === 's' ? shared[Number(value)] || '' : value;
            if ((chars += cell.length) > 64000) bad();
            return label + ':' + cell;
          }).join('\t');
          if (line.trim()) result.push(line);
        }
      }
      return result.join('\n');
    }
    async function readAttachment(file) {
      const name = file.name || '粘贴的图片';
      if (!file.size || file.size > 6 * 1024 ** 2) throw new Error('附件不能为空且单个不超过 6 MB。');
      if (/^image\/(png|jpeg|webp|gif)$/.test(file.type)) {
        const data = await new Promise((resolve, reject) => {
          const reader = new FileReader(); reader.onload = () => resolve(reader.result.split(',')[1]);
          reader.onerror = () => reject(new Error('图片读取失败。')); reader.readAsDataURL(file);
        });
        return { type: 'image', name, data, mediaType: file.type };
      }
      const bytes = new Uint8Array(await file.arrayBuffer());
      let text;
      try {
        const office = name.toLowerCase().match(/\.(docx|xlsx|pptx)$/)?.[1];
        if (office) text = await officeText(bytes, office);
        else {
          const encoding = bytes[0] === 255 && bytes[1] === 254 ? 'utf-16le' : bytes[0] === 254 && bytes[1] === 255 ? 'utf-16be' : 'utf-8';
          text = new TextDecoder(encoding, { fatal: true }).decode(bytes);
        }
        if (!text.trim() || /[\x00-\x08\x0b\x0c\x0e-\x1f\x7f]/.test(text) || text.startsWith('%PDF-')) throw Error();
      } catch { throw new Error(`${name} 无法提取正文。支持图片、文本、代码、DOCX、XLSX、PPTX；其他格式请转文本或截图。`); }
      return { name, type: 'text', text };
    }
    function Files({ files, store, botId, renderFactorySlot }) {
      const loadImage = React.useCallback(async ref => (await store.post({ action: 'image', botId, imageId: ref.attachmentId })).url, [botId, store]);
      const photos = files.filter(f => f.ref);
      const fallback = h('div', { className: 'mb-row' }, ...photos.map((f, i) => h(Photo, { key: i, image: f, loadImage })));
      return h('section', { className: 'mb-files' },
        !!photos.length && (renderFactorySlot?.('conversation.images.content', {
          images: photos.map(f => ({ attachment: f.ref, label: f.name })), loadImage, align: 'end', compact: true,
        }, { fallback }) ?? fallback),
        ...files.map((file, i) => !file.ref && h('span', { className: 'mb-chip', key: i }, file.name)));
    }
    function Photo({ image, loadImage }) {
      const [url, setUrl] = React.useState('');
      const dialog = React.useRef(null);
      React.useEffect(() => {
        let live = true; loadImage(image.ref).then(src => { if (live) setUrl(src); }).catch(() => {});
        return () => { live = false; };
      }, [image.ref.attachmentId, loadImage]);
      return !url ? h('span', null, image.name) : h(React.Fragment, null,
        btn(h('img', { src: url, alt: image.name }), () => dialog.current.showModal(), { className: 'mb-thumb' }),
        h('dialog', { ref: dialog, className: 'mb-lightbox', onClick: () => dialog.current.close() }, h('img', { src: url, alt: image.name })));
    }
    const markdownLabels = { code: { copyLabel: '复制代码', copiedLabel: '已复制' }, footnotes: '脚注' };
    function Answer({ text, streaming, renderFactorySlot }) {
      // 仅展示正文。禁用模型生成的图片语法（包括引用式图片），不为其加载远程资源。
      const safe = text.replace(/!\[/g, '！[');
      const { MarkdownText } = uiPrimitives();
      if (MarkdownText) return h(MarkdownText, { text: safe, streaming, labels: markdownLabels });
      const fallback = h('div', { className: 'mb-plain' }, text);
      return renderFactorySlot?.('conversation.chat.reasoning.content', { text: safe, running: !!streaming }, { fallback }) ?? fallback;
    }
    function Copy({ text }) {
      const [label, setLabel] = React.useState('复制');
      React.useEffect(() => { if (label !== '复制') { const timer = setTimeout(() => setLabel('复制'), 1800); return () => clearTimeout(timer); } }, [label]);
      if (label !== '复制') return h('small', { role: 'status' }, label);
      return iconButton('copy', '复制', async () => { try { await navigator.clipboard.writeText(text); setLabel('已复制'); } catch { setLabel('请选中文字复制'); } });
    }

    const invalidWake = '请另选未来的首次唤醒时间，避开时钟调整时跳过或重复的时段。';
    function wakeTimestamp(value) {
      const d = new Date(value);
      if (!(+d > Date.now()) || +d >= 253400000000000) return;
      // datetime-local 不带偏移。按本地年月日时分回读，拒绝 Date 自动进位的日期或跳时。
      const offset = d.getTimezoneOffset();
      if (new Date(+d - offset * 60000).toISOString().slice(0, 16) !== value) return;
      // 与聊天解析一致：回拨后若存在第二个相同的本地分钟，不代用户选择其一。
      const tomorrow = new Date(+d);
      tomorrow.setDate(d.getDate() + 1);
      const shift = tomorrow.getTimezoneOffset() - offset;
      if (shift > 0 && new Date(+d + shift * 60000).getTimezoneOffset() === tomorrow.getTimezoneOffset()) return;
      return +d;
    }

    function ScheduleCard({ draft, change, confirm, saving, manual = false }) {
      const patch = data => change({ ...draft, confirmFrequency: undefined, ...data });
      const relative = draft.repeat === 'countdown' || draft.repeat === 'interval';
      const seconds = relative && scheduleSeconds(draft);
      const high = draft.repeat === 'interval' && seconds > 0 && seconds < 60;
      const timing = scheduleTiming(draft);
      const valid = draft.prompt.trim() && timing;
      const error = relative ? !seconds && '请填写正整数，换算后须为 1 至 2147483647 秒。' : draft.at && !timing && invalidWake;
      return h('section', { className: 'mb-stack mb-timing' + (manual ? '' : ' mb-card mb-task'), 'aria-label': manual ? '添加定时任务' : '确认定时任务' },
        !manual && h('strong', null, '创建定时任务'),
        h('label', null, manual ? '任务内容' : '到时让管家说什么？', h('textarea', { rows: manual ? 3 : 2, value: draft.prompt, maxLength: 4000, disabled: saving,
          placeholder: '例如：提醒我站起来活动一下', onChange: e => patch({ prompt: e.target.value }) })),
        h('div', { className: 'mb-row' },
          h(MenuChoice, { label: '重复', value: draft.repeat, options: timingChoices, onChange: repeat => patch({ repeat }), disabled: saving }),
          relative ? h(React.Fragment, null,
            h('label', { className: 'mb-spacer' }, '时长', h('input', { type: 'text', inputMode: 'numeric', value: draft.amount,
              placeholder: '正整数', disabled: saving, onChange: e => patch({ amount: e.target.value.replace(/[０-９]/g, c => String.fromCharCode(c.charCodeAt(0) - 0xfee0)) }) })),
            h(MenuChoice, { label: '时间单位', value: draft.unit, options: timingUnits, onChange: unit => patch({ unit }), disabled: saving }))
            : h('label', { className: 'mb-spacer' }, '首次唤醒（本地时间）', h('input', { type: 'datetime-local', value: draft.at, disabled: saving, onChange: e => patch({ at: e.target.value }) }))),
        error && h('small', { role: 'alert' }, error),
        h('small', null, relative ? '从确认受理时起计时。' + (draft.repeat === 'interval' ? '首次到时后按此间隔循环，直至移除。' : '到时仅执行一次。')
          : '也可选择「倒计时」或「固定间隔循环」，按秒、分钟或小时设置。'),
        high && h('label', { className: 'mb-frequency' }, h('input', { type: 'checkbox', checked: draft.confirmFrequency === seconds,
          disabled: saving, onChange: e => patch({ confirmFrequency: e.target.checked ? seconds : undefined }) }),
          `我已确认每 ${seconds} 秒调用一次模型，按此间隔估算每小时约 ${Math.round(3600 / seconds)} 次（不含记忆整理），可能产生较高费用。`),
        draft.repeat === 'interval' && seconds >= 60 && h('small', null, `每 ${draft.amount} ${timingUnits.find(u => u.id === draft.unit).label}调用一次模型，可能产生费用。`),
        !manual && h('small', null, '确认后才会调用当前模型定时回复。DSH 离线错过不补发。'),
        h('div', { className: 'mb-row' }, btn(manual ? '添加任务' : '确认创建', confirm, { className: 'mb-primary', disabled: saving || !valid }),
          !manual && btn('取消', () => change(null), { disabled: saving })));
    }
    const timingChoices = [...cycles,
      { id: 'countdown', label: '倒计时（仅一次）' }, { id: 'interval', label: '固定间隔循环' }];
    const timingUnits = [{ id: 's', label: '秒', factor: 1 }, { id: 'm', label: '分钟', factor: 60 }, { id: 'h', label: '小时', factor: 3600 }];
    function scheduleDraft({ prompt = '', repeat = 'once', at = '', seconds } = {}) {
      // 仅在打开草稿时折算；编辑时保留用户所选单位，不在输入途中自动跳位。
      const unit = seconds ? timingUnits.findLast(u => seconds % u.factor === 0) : timingUnits[1];
      if (typeof at === 'number') at = new Date(at - new Date(at).getTimezoneOffset() * 60000).toISOString().slice(0, 16);
      return { prompt, at, repeat: seconds && repeat === 'once' ? 'countdown' : repeat,
        amount: seconds ? String(seconds / unit.factor) : '', unit: unit.id };
    }
    function scheduleSeconds({ amount, unit }) {
      if (!/^\d{1,10}$/.test(amount)) return 0;
      const seconds = Number(amount) * timingUnits.find(u => u.id === unit)?.factor;
      return Number.isSafeInteger(seconds) && seconds > 0 && seconds <= 2147483647 ? seconds : 0;
    }
    function scheduleTiming(draft) {
      // 仅提交当前模式需要的字段；渲染与提交时都检查，不使用上次有效值或客户端预估时刻。
      const { repeat, confirmFrequency } = draft;
      if (repeat !== 'countdown' && repeat !== 'interval') {
        const at = wakeTimestamp(draft.at);
        return at && { at, repeat };
      }
      const seconds = scheduleSeconds(draft);
      if (!seconds) return;
      if (repeat === 'countdown') return { seconds, repeat: 'once' };
      if (seconds >= 60) return { seconds, repeat };
      if (confirmFrequency === seconds) return { seconds, repeat, confirmFrequency };
    }
    function taskTimeLabel({ at, repeat, seconds }) {
      if (!seconds) return `${dateLabel(at)} · ${repeatLabels[repeat]}`;
      const parts = [seconds % 60, Math.floor(seconds / 60) % 60, Math.floor(seconds / 3600)];
      const span = parts.map((n, i) => n ? `${n} ${timingUnits[i].label}` : '').reverse().filter(Boolean).join(' ');
      const label = repeat === 'interval' ? `每 ${span}` : `倒计时 ${span}（仅一次）`;
      return `${new Date(at).toLocaleString('zh-CN', { hour12: false })} · ${label}`;
    }
    function useBotDraft(store, id, active) {
      React.useLayoutEffect(() => { if (active) return store.protect(id); }, [store, id, active]);
    }
    function Activity({ activity }) {
      if (!activity) return null;
      const { agent, events, result, handoff, ms, models } = activity;
      const status = { completed: '管家已完成回复', failed: '管家回复失败或中断', cancelled: '管家回复已取消' }[result];
      const duration = ms => (ms / 1000).toFixed(1) + ' 秒';
      const counts = agent && [agent.turn != null && '第 ' + agent.turn + ' 轮', agent.step != null && '第 ' + agent.step + ' 步',
        agent.steps != null && '累计 ' + agent.steps + ' 步', agent.turns != null && '累计 ' + agent.turns + ' 轮'].filter(Boolean).join(' · ');
      return h('div', { className: 'mb-activity' },
        status && h('strong', null, status + ' · ' + duration(ms)),
        agent && h('div', null, '关联 Agent · ' + agent.label + (counts ? ' · ' + counts : '')),
        handoff && h('div', null, '交接 · ' + handoff.label),
        events.length > 0 && h('details', null,
          h('summary', null, '活动记录 · ' + models + ' 次管家模型请求 · 最近 ' + events.length + ' 条'),
          h('ol', null, ...events.map((e, i) => h('li', { key: i }, h('time', null, duration(e.ms)), e.source + ' · ' + e.label)))));
    }
    function BotProgress({ start, phase, tools, lastTool, activity }) {
      const [now, setNow] = React.useState(Date.now);
      React.useEffect(() => {
        const timer = setInterval(() => setNow(Date.now()), 1000);
        return () => clearInterval(timer);
      }, []);
      const elapsed = Math.max(0, Math.floor((now - start) / 1000));
      const latest = activity?.events.at(-1);
      if (latest) {
        const current = latest.source + ' · ' + latest.label;
        phase = now - start - latest.ms >= 8000 ? '等待新事件 · 上次：' + current : current;
      }
      const tool = tools ? `第 ${tools} 次调用 · ${lastTool}` : '';
      return h('div', { className: 'mb-progress', title: [phase, tool].filter(Boolean).join(' · ') },
        h('span', { className: 'mb-pulse', 'aria-hidden': true }),
        h('strong', { role: 'status', className: 'mb-ellipsis' }, phase),
        tool && h('span', { className: 'mb-ellipsis' }, tool),
        h('span', { className: 'mb-elapsed' }, elapsed + ' 秒'));
    }
    function HistoryTools({ bot, profile, store, pending, progress }) {
      const reason = bot.busy ? '请等本轮结束或先停止回答' : profile.summarizing ? '本组正在整理记忆，请稍候' :
        !bot.messages.length && !bot.error ? '当前对话暂无记录' : pending ? '请先完成当前操作' : '';
      const asking = store.getSnapshot().asking;
      const submitting = asking?.id === bot.id;
      return h('div', { className: 'mb-row mb-history' },
        bot.busy || submitting ? h(BotProgress, { start: submitting ? asking.at : bot.messages.at(-1)?.at,
          phase: bot.busy ? progress?.phase || '正在处理请求' : '正在发送', tools: progress?.tools, lastTool: progress?.lastTool, activity: progress?.activity })
          : profile.summarizing && h('small', null, reason),
        btn('清空聊天记录', () => store.manage(bot, 'clearHistory'), { disabled: !!reason, title: reason || '仅清空「' + bot.name + '」的聊天记录', 'aria-haspopup': 'dialog' }));
    }
    // 只解析本轮输入，不从原对话、模型回答或附件推断授权。短编号也可用「会话 ID: xxx」。
    function sessionReferences(text) {
      const ids = new Set();
      for (const m of text.matchAll(/(?:会话|对话|session)\s*(?:id|编号)\s*[:：=]\s*`?([a-z0-9_-]{1,160})(?![a-z0-9_-])|(?<![a-z0-9_-])(session-[a-z0-9_-]{1,152})(?![a-z0-9_-])/gi)) ids.add(m[1] || m[2]);
      return [...ids];
    }
    function BotChat({ bot, data, owner, store, saving, profile, fallback, renderFactorySlot }) {
      const [, redraw] = React.useState(null);
      const savedDraft = store.drafts.get(bot.id), draft = savedDraft || { text: '', files: [] };
      const { text, files } = draft;
      const proposal = React.useMemo(() => bot.messages.findLast(m => m.proposal)?.proposal, [bot.messages]);
      const task = !proposal ? draft.task : draft.proposal?.id === proposal.id ? draft.proposal
        : { ...scheduleDraft(proposal), id: proposal.id };
      const refs = sessionReferences(text);
      const source = bot.link || bot.source;
      const [sending, setSending] = React.useState(false), [reading, setReading] = React.useState(false);
      const [error, setError] = React.useState(''), [drag, setDrag] = React.useState(false);
      const [partial, setPartial] = React.useState(null), [below, setBelow] = React.useState(false);
      const log = React.useRef(null), input = React.useRef(null), picker = React.useRef(null), follow = React.useRef(true);
      const ready = data.models.find(m => m.id === bot.modelId);
      const edit = store.edits.get(bot.id);
      const pending = sending || reading || saving || !!edit;
      const cannotSee = !ready?.vision && files.some(f => f.type === 'image');
      const progress = bot.busy ? (partial?.id === bot.requestId && partial &&
        (partial.activity?.revision ?? 0) >= (bot.activity?.revision ?? 0) ? partial : bot) : null;
      const preview = progress?.text ?? bot.preview;
      const update = patch => {
        const next = { ...draft, ...patch };
        store.drafts.set(bot.id, next); redraw(next); setError('');
      };
      const bottom = () => { const n = log.current; if (n) { follow.current = true; n.scrollTop = n.scrollHeight; setBelow(false); } };
      useBotDraft(store, bot.id, reading);
      React.useLayoutEffect(() => { if (proposal) bottom(); }, [proposal?.id]);
      React.useLayoutEffect(() => {
        if (follow.current || !bot.messages.length) bottom();
        if (!bot.busy) setPartial(null);
      }, [bot.messages.length, bot.messages.at(-1)?.at, bot.busy, preview, progress?.activity?.revision, !!task]);
      React.useLayoutEffect(() => {
        const n = input.current;
        if (n) { n.style.height = 'auto'; n.style.height = n.scrollHeight + 'px'; }
      }, [text, !!task]);
      React.useEffect(() => {
        if (bot.busy && bot.requestId) return store.watch(bot, setPartial);
      }, [store, bot.id, bot.requestId, bot.busy]);
      async function addFiles(list) {
        if (reading || sending || task || !list.length) return;
        setReading(true); setError('');
        try {
          const batch = [...list];
          if (files.length + batch.length > 6 || batch.reduce((n, f) => n + f.size, 0) > 12 * 1024 ** 2) throw Error('每次最多 6 个附件、单批 12 MB。');
          const incoming = [...files];
          for (const file of batch) incoming.push(await readAttachment(file));
          if (incoming.reduce((n,f) => n + (f.data?.length || 0),0) > 8 * 1024 ** 2) throw Error('图片合计不能超过 6 MB。');
          if (incoming.reduce((n,f) => n + (f.text?.length || 0),0) > 64000) throw Error('文档正文合计不能超过 64000 字符。');
          if (input.current) update({ files: incoming });
        } catch (e) { setError(e.message || '添加失败，请重新选择。'); }
        finally { setReading(false); input.current?.focus(); }
      }
      function manualTask() {
        if (files.length) { setError('定时任务只使用文字，请先移除附件。'); return; }
        follow.current = true;
        update({ task: { ...scheduleDraft({ prompt: text }), source: text.trim() } });
      }
      function changeTask(candidate) {
        if (!proposal) return update({ task: candidate });
        if (candidate) return update({ proposal: candidate });
        return store.run({ action: 'cancelProposal', botId: bot.id, historyId: bot.historyId, proposalId: proposal.id });
      }
      function askRequest(prompt) {
        const body = { action: 'ask', botId: bot.id, historyId: bot.historyId, prompt };
        const [sessionId] = sessionReferences(prompt);
        if (sessionId) body.sessionId = sessionId;
        if (source || sessionId) body.modelId = bot.modelId;
        if (/动画|动效|动态|滚动|滚轮|呼吸|流星|红框|绿框|流光|强制颜色|降低动|reduced.motion/i.test(prompt)) {
          body.display = { reducedMotion: motion.getSnapshot(), forcedColors: !!window.matchMedia?.('(forced-colors: active)').matches };
        }
        return body;
      }
      async function send() {
        if (pending || bot.busy || cannotSee || (!text.trim() && !files.length)) return;
        if (refs.length > 1) return setError('请只保留要关联的那个会话 ID。');
        setSending(true); follow.current = true;
        await store.run({ ...askRequest(text.trim()), attachments: files });
        setSending(false); input.current?.focus();
      }
      async function confirm() {
        if (pending || bot.busy) return;
        const timing = scheduleTiming(task);
        if (!timing || !task.prompt.trim()) return changeTask(task); // 卡片打开后时间可能已过，刷新提示并保留草稿。
        setSending(true); follow.current = true;
        await store.run({ action: 'schedule', confirm: true, botId: bot.id, historyId: bot.historyId, ...timing,
          prompt: task.prompt, ...(proposal ? { proposalId: proposal.id } : { fromChat: task.source || ('设置定时任务：' + task.prompt).slice(0, 4000) }) });
        setSending(false);
      }
      const fill = value => { update({ text: value }); input.current?.focus(); };
      const stop = () => store.run({ action: 'stop', botId: bot.id, requestId: bot.requestId });
      const hasContent = !!(text.trim() || files.length);
      // 流式分片只改变当前回复。历史正文、附件与活动保留原 React 子树，避免每帧重新解析所有 Markdown。
      // 同长度替换、切换管家、编辑和任务卡片仍取当前快照；按钮闭包与本轮草稿一起失效。
      const history = React.useMemo(() => bot.messages.map((m, i) => {
        const mine = m.role === 'user', previous = bot.messages[i - 1];
        return h('article', { key: `${i}-${m.at}`, className: mine ? 'mb-you' : 'mb-bot' },
          !mine && h('header', { className: 'mb-row' }, h(BotFace, { avatar: bot.avatar, fallback, size: 26 }), h('strong', null, bot.name)),
          m.files?.length > 0 && h(Files, { files: m.files, store, botId: bot.id, renderFactorySlot }),
          mine ? h('div', { className: 'mb-plain' }, m.text) : h(Answer, { text: m.text, renderFactorySlot }),
          h(Activity, { activity: bot.activities?.[i] }),
          h('footer', { className: 'mb-row' }, h('small', null, dateLabel(m.at)), h(Copy, { text: m.text }),
            mine && !task && iconButton('edit', '编辑', () => { fill(m.text); if (m.files) setError('仅带回文字，如需附件请重新添加。'); }, { disabled: pending || hasContent }),
            !mine && !task && previous?.role === 'user' && !previous.files && !previous.local && i === bot.messages.length - 1 && iconButton('retry', '重新生成', () => {
              follow.current = true; void store.run(askRequest(previous.text));
            }, { disabled: pending || bot.busy })));
      }), [bot, store, fallback, renderFactorySlot, pending, hasContent, !!task, savedDraft]);
      return h('div', { className: 'mb-chat' + (drag ? ' mb-drag' : ''),
        onDragOver(e) { if (e.dataTransfer.types.includes('Files')) { e.preventDefault(); e.stopPropagation(); setDrag(true); } },
        onDragLeave(e) { if (!e.currentTarget.contains(e.relatedTarget)) setDrag(false); },
        onDrop(e) { e.stopPropagation(); e.preventDefault(); setDrag(false); void addFiles(e.dataTransfer.files); } },
        (source || refs.length > 0) && h('div', { className: 'mb-row mb-source' },
          h('strong', { className: 'mb-ellipsis mb-spacer', title: refs[0] || source?.id },
            refs.length > 1 ? '一次只能引用一个会话' : refs.length ? '发送后关联 · ' + refs[0] : '关联会话 · ' + source.title),
          h('small', null, '对话摘录发给' + (bot.source ? '主管家' : '当前') + '模型，可直接交办操作'),
          bot.link && !refs.length && btn('解除引用', () => store.run({ action: 'unlink', botId: bot.id, historyId: bot.historyId }), { disabled: pending || bot.busy })),
        h(HistoryTools, { bot, profile, store, pending, progress }),
        h('div', { className: 'mb-log', ref: log, role: 'log', 'aria-label': `${bot.name}的对话`,
          onScroll(e) { const n = e.currentTarget; follow.current = n.scrollHeight - n.scrollTop - n.clientHeight < 72; setBelow(!follow.current); } },
          !bot.messages.length && !task && h('div', { className: 'mb-welcome' }, h(BotFace, { avatar: bot.avatar, fallback, size: 70 }),
            h('h2', null, `你好，我是${bot.name}`), h('p', null, source ? '直接问这段对话，不用再贴原文。' : '问我 DSH 怎么用，或粘贴会话 ID，结合那段对话提问。'),
            ...(source ? ['总结这段对话，哪些事已经做完了？', '最后一段回答是什么意思？', '接下来我应该怎么操作？'] :
              ['第一次用 AI，Agent 是什么？我该怎么开始？', '怎样把一个项目添加到工作区？', '如何选择模型并开始新会话？', '每天早上9点提醒我喝水']).map(q => btn(q, () => fill(q), { key: q }))),
          history,
          bot.busy && h('article', { className: 'mb-bot' }, h('header', { className: 'mb-row' }, h(BotFace, { avatar: bot.avatar, fallback, size: 26 }),
            h('strong', null, bot.name)),
            h(Activity, { activity: progress?.activity }),
            preview && h(Answer, { text: preview, streaming: true, renderFactorySlot })),
          bot.error && h('p', { role: 'alert' }, bot.error),
          task && h(React.Fragment, null, task.source && h('article', { className: 'mb-you' }, h('div', { className: 'mb-plain' }, task.source)),
            h(ScheduleCard, { key: proposal?.id, draft: task, change: changeTask, confirm, saving: pending || bot.busy }))),
        below && btn('↓ 回到最新', bottom, { className: 'mb-latest' }),
        (error || cannotSee) && h('small', { role: 'alert' }, error || '当前模型不能识图，请切换到带「识图」标记的模型。'),
        !task && h('div', { className: 'mb-compose' },
          !!files.length && h('div', { className: 'mb-files' }, ...files.map((f,i) => h('span', { key: i, className: 'mb-chip', title: f.name },
            f.data && h('img', { src: 'data:' + f.mediaType + ';base64,' + f.data, alt: '' }), h('span', { className: 'mb-ellipsis' }, f.name),
            btn('×', () => update({ files: files.filter((_,j) => i !== j) }), { disabled: sending || reading, 'aria-label': '移除 ' + f.name })))),
          h('div', { className: 'mb-tools' },
            h('input', { hidden: true, type: 'file', multiple: true, ref: picker, 'aria-label': '附件', onChange(e) {
              const files = [...e.target.files]; e.target.value = ''; void addFiles(files);
            } }),
            iconButton('attach', '添加图片或文件', () => picker.current.click(), { disabled: reading || sending }),
            iconButton('time', '定时提醒', manualTask, { title: '手动填写定时提醒；也可发送消息让模型拟定，确认后才创建', disabled: pending || bot.busy }),
            h('textarea', { ref: input, rows: 1, value: text, readOnly: sending || reading, maxLength: 4000, 'aria-label': '向管家提问',
              placeholder: '给' + bot.name + '发消息…', onChange: e => update({ text: e.target.value }),
              onPaste(e) { if (e.clipboardData.files.length) { e.preventDefault(); e.stopPropagation(); void addFiles(e.clipboardData.files); } },
              onKeyDown(e) {
                if (e.nativeEvent.isComposing || e.keyCode === 229) return;
                if (e.key === 'Escape' && bot.busy) { e.preventDefault(); e.stopPropagation(); void stop(); }
                if (e.key === 'Enter' && !e.shiftKey) { e.preventDefault(); e.stopPropagation(); void send(); }
              } }),
            h(MenuChoice, { compact: true, label: '对话模型', value: edit?.fields.modelId || bot.modelId, options: modelChoices(data),
              onChange: modelId => store.modify(bot, profile, { modelId }), disabled: !!bot.source || bot.busy || saving }),
            bot.busy ? iconButton('stop', '停止回答', stop, { className: 'mb-primary', title: '停止回答 (Esc)', disabled: saving })
              : iconButton('send', '发送', () => send(), { className: 'mb-primary', title: '发送 (Enter)', disabled: !hasContent || pending || cannotSee || refs.length > 1 }))),
        !task && h('small', { className: 'mb-foot' }, reading ? '正在读取附件…' : files.length ? '附件仅用于这次问答，发送前请确认已脱敏。' :
          source ? (bot.source ? '模型跟随主管家 · ' : '') + '关联问答不自动写入组记忆 · Shift + Enter 换行' :
          `${bot.parentId ? '与' + owner.name + '共用记忆' : '本组记忆'} · Shift + Enter 换行`));
    }

    function BotSchedule({ bot, data, store, saving }) {
      const [draft, setDraft] = React.useState(() => scheduleDraft());
      const [confirm, setConfirm] = React.useState(null);
      useBotDraft(store, bot.id, !!(draft.prompt || draft.at || draft.amount || draft.repeat !== 'once'));
      const tasks = data.tasks.filter(t => t.botId === bot.id).sort((a, b) => a.at - b.at);
      async function schedule() {
        if (saving) return;
        const timing = scheduleTiming(draft);
        if (!timing || !draft.prompt.trim()) return setDraft({ ...draft });
        const result = await store.run({ action: 'schedule', confirm: true, botId: bot.id, prompt: draft.prompt, ...timing });
        if (result) setDraft(scheduleDraft());
      }
      return h('div', { className: 'mb-stack' }, h('h3', null, `${bot.name}的定时任务`),
        h('small', null, '仅按你设置的任务唤醒，使用所选模型回答并写入这个对话。需要 DSH 正在运行，离线错过不补发。'),
        ...tasks.map(task => h('div', { className: 'mb-card mb-stack', key: task.id },
          h('div', { className: 'mb-row' }, h('strong', { className: 'mb-spacer' }, taskTimeLabel(task)),
            confirm === task.id ? h(React.Fragment, null, btn('保留', () => setConfirm(null)), btn('确认移除', async () => {
              if (await store.run({ action: 'unschedule', taskId: task.id })) setConfirm(null);
            }, { className: 'mb-danger', disabled: saving })) : btn('移除', () => setConfirm(task.id))),
          h('p', null, task.prompt), task.error && h('p', { role: 'alert' }, task.error))),
        !tasks.length && h('p', { className: 'mb-card' }, '未设置任务，不会主动发消息。'),
        h(ScheduleCard, { draft, change: setDraft, confirm: schedule, saving, manual: true }));
    }

    function settingFields(bot, profile) {
      return { name: bot.name, avatar: bot.avatar, modelId: bot.modelId, soul: profile.soul,
        experience: profile.experience, trivia: profile.trivia, profileVersion: profile.version };
    }
    function BotSettings({ bot, profile, owner, saving, data, store, fallback }) {
      const [confirm, setConfirm] = React.useState(null);
      const [notice, setNotice] = React.useState('');
      const group = data.bots.filter(b => b.profileId === bot.profileId);
      const edit = store.edits.get(bot.id);
      const fields = edit?.fields ?? settingFields(bot, profile);
      const modify = (name, value) => { setConfirm(null); setNotice(''); store.modify(bot, profile, { [name]: value }); };
      async function reset() {
        const result = await store.run({ action: 'reset', confirm: true, profileVersion: confirm, botId: bot.id });
        if (result) { setConfirm(null); setNotice('记忆已重置。'); }
      }
      return h('div', { className: 'mb-stack' },
        h('h3', null, `${bot.name} · ${bot.parentId ? '助手' : bot.id === data.bots[0].id ? '主管家' : '独立分管家'}`),
        h(AvatarEditor, { avatar: fields.avatar, onChange: v => modify('avatar', v), fallback, store, botId: bot.id }),
        h('div', { className: 'mb-row' },
          h('label', { className: 'mb-spacer' }, '名字', h('input', { type: 'text', value: fields.name, maxLength: 32, onChange: e => modify('name', e.target.value) })),
          h('div', { className: 'mb-spacer mb-model' }, bot.source ? '模型跟随主管家' : '管家模型', h(MenuChoice, { label: '管家模型', value: fields.modelId,
            options: modelChoices(data), disabled: !!bot.source, onChange: id => modify('modelId', id) }))),
          h('div', { className: 'mb-row' }, h('small', { role: 'status', className: 'mb-spacer' },
            !fields.name.trim() ? '请填写名字，修改尚未保存。' : edit?.failed ? '自动保存失败，保留了修改。' : edit ? '正在自动保存…' : notice || '已自动保存'),
            edit && !edit.writing && btn('放弃修改', () => store.discard(bot.id))),
        h('small', null, '仅用于当前身份，不修改 DSH 默认模型。请勿在管家对话或记忆中填写凭据。'),
        h('div', { className: 'mb-card mb-stack' },
          h('strong', null, group.length > 1 ? `共用 Soul 与记忆：${group.map(b => b.name).join('、')}` : '独立 Soul 与记忆'),
          h('small', null, `有新对话才每 3 小时由${owner.name}的模型整理。修改下列内容将同步给同组成员，停止本组在途回答，旧聊天不再作为上下文。`),
          profile.lastSummaryAt && h('small', null, `上次整理 ${dateLabel(profile.lastSummaryAt)}`),
          profile.error && h('p', { role: 'alert' }, profile.error),
          h('div', null, btn('使用初始模板', () => modify('soul', data.soulTemplate), { disabled: fields.soul === data.soulTemplate })),
          ...[['soul', 'Soul · 性格与风格', '例如：回答简洁，先给出 DSH 按钮位置。'],
            ['experience', 'Memory · 经验与教训', '重要偏好、纠错记录、已验证的操作方法'],
            ['trivia', 'Memory · 琐事', '近期话题与临时细节']].map(([field, label, placeholder]) => h('label', { key: field }, label,
              h('textarea', { value: fields[field], placeholder, rows: 3, maxLength: 8000, onChange: e => modify(field, e.target.value) })))),
        !confirm && h('div', null, btn('重置记忆', () => setConfirm(profile.version), { className: 'mb-danger', disabled: !!edit || saving })),
        confirm && h('div', { className: 'mb-card mb-stack', role: 'alert' },
          `确认清空${group.map(b => b.name).join('、')}的经验与琐事？保留 Soul 和聊天记录，旧记录不再传给模型。此操作不可撤销。`,
          h('div', { className: 'mb-row' }, btn('取消', () => setConfirm(null)), btn('确认重置', reset, { className: 'mb-danger', disabled: saving }))));
    }

    const botStyle = `
      .mb-seat,.mb-face { display:inline-flex; align-items:center; justify-content:center; flex:none; }
      .mb-seat { gap:4px; color:inherit; font:600 13px/1.45 system-ui,sans-serif; }
      .mb-seat.mb-wide { padding-block:1px; width:100%; min-width:0; justify-content:flex-start; }
      .mb-brand { display:flex; flex-direction:column; align-items:center; gap:2px; min-width:0; }
      .mb-wide .mb-brand { width:clamp(54px,22%,60px); flex:none; }
      .mb-channels { flex:1; min-width:0; display:flex; flex-direction:column; padding:0;
        max-height:min(224px,32vh); overflow-y:auto; overscroll-behavior:contain; scrollbar-width:thin; }
      .mb-channel,.mb-bar { display:flex; align-items:center; min-width:0; box-sizing:border-box; }
      .mb-channel { flex:none; cursor:pointer; font-size:12px; font-weight:500; line-height:15px; padding:1px 0; }
      .mb-channel + .mb-channel:not(.mb-child) { margin-top:2px; }
      .mb-seat svg.mb-bend,.mb-menu svg.mb-bend { flex:none; width:10px; height:10px; margin-right:2px; opacity:.58; vertical-align:middle; }
      .mb-bar { flex:1; gap:5px; height:27px; border-radius:999px; padding:0 8px; background:color-mix(in srgb,var(--dsw-alias-bg-base,Canvas) 78%,transparent);
        box-shadow:inset 0 0 0 1px #08896618; transition:background .17s; }
      .mb-child .mb-bar { height:24px; font-size:11.5px; font-weight:400; }
      .mb-channel:hover .mb-bar,.mb-channel[data-current=true] .mb-bar { background:#18ae8521; box-shadow:inset 0 0 0 1px #13a57950; }
      .mb-dot { width:5px; height:5px; background:currentColor; border-radius:50%; opacity:.35; flex:none; }
      .mb-channel[data-current=true] .mb-dot,.mb-dot.mb-working { opacity:1; background:#11b486; }
      .mb-ellipsis { white-space:nowrap; overflow:hidden; text-overflow:ellipsis; min-width:0; }
      .mb-seat-title { font-size:12px; line-height:16px; font-weight:500; white-space:nowrap; }
      .mb-seat-name { max-width:100%; overflow:hidden; text-overflow:ellipsis; white-space:nowrap; }
      .mb-face { box-sizing:border-box; border-radius:50%; overflow:hidden; color:#126654;
        background:linear-gradient(150deg,#f2fff8,#c5ece7); box-shadow:0 0 0 1px #19856c24,0 3px 8px #102a2110; }
      .mb-face.mb-petals { background:#fff; }
      .mb-face img,.mb-face svg { display:block; width:100%; height:100%; object-fit:cover; border-radius:inherit; }
      /* 仍由 DSH 提供按钮、可访问名称和导航。只调整承载管家插槽的那一行。 */
      nav button:has(.mb-seat) { height:auto; justify-content:center; gap:0; padding:3px; }
      nav button:has(.mb-wide) { min-height:96px; padding-inline:8px; }
      nav button:has(.mb-seat) > span:has(.mb-seat) { width:100%; min-width:0; flex:1; pointer-events:auto; height:auto; overflow:visible; }
      nav button:has(.mb-seat) > span:has(.mb-seat) + span { display:none; }
      .mb-brand:hover .mb-face { box-shadow:0 0 0 3px #2cb99038; }
      .mb-app { --mb-ink:var(--dsw-alias-label-primary,CanvasText); --mb-muted:var(--dsw-alias-label-secondary,GrayText);
        --mb-line:var(--dsw-alias-border-l3,color-mix(in srgb,currentColor 14%,transparent));
        --mb-tint:color-mix(in srgb,#18a283 11%,transparent); --mb-edge:color-mix(in srgb,#18a283 40%,transparent);
        display:flex; flex-direction:column; align-self:stretch; min-width:0; min-height:0;
        font:400 14px/1.55 system-ui,'Microsoft YaHei',sans-serif; overflow-wrap:anywhere; color:var(--mb-ink); pointer-events:auto; }
      .mb-app,.mb-app * { box-sizing:border-box; }
      .mb-app.mb-full { width:100%; height:100%; flex:1 1 0%; overflow:auto; padding:12px clamp(12px,3vw,42px) 20px;
        background:radial-gradient(ellipse 42% 33% at 50% 37%,#20b19209,transparent 85%); }
      .mb-app.mb-inline { width:100%; padding:4px 2px 18px; }
      .mb-app :is(h2,h3,p) { margin:0; color:inherit; }
      .mb-app h2 { font-size:22px; letter-spacing:.02em; }
      .mb-app h3 { font-size:16px; }
      .mb-app small,.mb-welcome p { color:var(--mb-muted); font-size:12px; }
      .mb-app [role=alert],.mb-app button.mb-danger { color:var(--dsw-alias-state-error-primary,#ce374b); }
      .mb-app :is(button:not(.mb-bot *:not(footer *)),input:not([type=checkbox],[type=range],[type=file]),textarea,.mb-upload) {
        display:block; background:transparent; color:inherit; border:1px solid var(--mb-line); border-radius:9px;
        padding:7px 11px; font:inherit; text-align:start; min-width:0; max-width:100%; }
      .mb-app :is(button:not(.mb-bot *:not(footer *)),.mb-upload) { display:inline-flex; justify-content:center; cursor:pointer; align-items:center; font-size:13px; }
      .mb-app :is(button:not(.mb-bot *:not(footer *)),.mb-upload) { padding:6px 12px; font-weight:500; }
      .mb-app :is(button:not(.mb-bot *:not(footer *)),.mb-upload):hover:not(:disabled),.mb-app button[aria-pressed=true] { background-color:var(--mb-tint); border-color:var(--mb-edge); }
      .mb-app button:disabled { opacity:.5; cursor:not-allowed; }
      .mb-app button.mb-primary { background:#08755d; border-color:transparent; color:white; }
      .mb-app button.mb-primary:hover:not(:disabled) { background:#07624f; }
      .mb-app button.mb-light { border-color:transparent; }
      .mb-app :focus-visible,.mb-app .mb-upload:focus-within { outline:2px solid #25987d; outline-offset:2px; }
      .mb-app :is(textarea,input[type=text],input[type=datetime-local],input[type=range]) { width:100%; margin-top:4px; accent-color:#118069; }
      .mb-app textarea { resize:vertical; line-height:1.6; user-select:text; }
      .mb-app .mb-upload { position:relative; overflow:hidden; }
      .mb-upload input { position:absolute; inset:0; width:100%; opacity:0; cursor:pointer; }
      .mb-app .mb-row { display:flex; flex-direction:row; flex-wrap:wrap; align-items:center; gap:8px; }
      .mb-app .mb-spacer { flex:1; min-width:0; }
      .mb-row label.mb-spacer { flex-basis:165px; }
      .mb-head { margin-bottom:12px; padding:6px 0 12px; border-bottom:1px solid var(--mb-line); }
      .mb-head strong { font-size:16px; }
      .mb-app .mb-head button.mb-diy-open { gap:6px; padding:6px 13px; border-radius:100px; font-weight:600;
        color:color-mix(in srgb,#1876fa 81%,var(--mb-ink)); border-color:#5285ff2b;
        background:linear-gradient(112deg,#368bff18,#9b62fd18); box-shadow:inset 0 1px #ffffff28; }
      .mb-app .mb-head button.mb-diy-open:hover:not(:disabled) { border-color:#428aff52; background:#428aff23; }
      .mb-diy-open svg { color:color-mix(in srgb,#8953ff 80%,currentColor); }
      .mb-app dialog.mb-diy { --blue:color-mix(in srgb,#007aff 82%,var(--mb-ink)); --surface:var(--dsw-alias-bg-base,Canvas);
        color:var(--mb-ink); background:transparent; width:min(500px,calc(100vw - 28px)); max-width:none; max-height:none;
        padding:0; margin:auto; border:0; border-radius:26px; overflow:hidden; font:14px/1.45 -apple-system,BlinkMacSystemFont,'Segoe UI','Microsoft YaHei UI',sans-serif;
        box-shadow:0 32px 95px #07132f38,0 8px 24px #0c14301c,0 0 0 1px #586e8c24; }
      .mb-diy::backdrop { background:#10162642; backdrop-filter:blur(9px) saturate(115%); }
      .mb-diy-sheet { display:flex; flex-direction:column; max-height:min(700px,calc(100dvh - 34px)); padding:22px 0 0;
        border:1px solid #ffffff30; border-radius:inherit; background:radial-gradient(ellipse 78% 190px at 0 0,#4b9aff18,transparent),
        radial-gradient(ellipse 75% 160px at 95% 0,#a594fa14,transparent),color-mix(in srgb,var(--surface) 96%,transparent);
        backdrop-filter:blur(35px) saturate(165%); }
      .mb-diy-top { display:flex; align-items:center; gap:13px; margin:0 21px 18px; }
      .mb-diy-mark { display:grid; place-items:center; color:white; width:46px; height:46px; flex:none; border-radius:14px;
        background:radial-gradient(circle at 10% 0%,#54ceff,transparent 58%),linear-gradient(135deg,#148bff 12%,#6861f7 64%,#c985fb);
        box-shadow:0 5px 13px #4554d732,inset 0 1px 2px #ffffff80,inset 0 -1px 2px #3849b04a; }
      .mb-app .mb-diy-top h2 { font-size:19px; font-weight:650; letter-spacing:-.35px; }
      .mb-app .mb-diy-top p { margin:3px 0 0; font-size:12px; color:var(--mb-muted); }
      .mb-app .mb-diy button.mb-diy-x { margin-left:auto; align-self:flex-start; border:0; padding:0; width:27px; height:27px; flex:none;
        background:color-mix(in srgb,currentColor 8%,transparent); color:var(--mb-muted); border-radius:50%; }
      .mb-app .mb-diy button.mb-diy-x:hover:not(:disabled) { background:color-mix(in srgb,currentColor 14%,transparent); }
      .mb-diy-search { flex:none; margin:0 20px 13px; padding:0 11px; height:38px; border-radius:12px; display:flex; align-items:center;
        gap:8px; color:var(--mb-muted); background:color-mix(in srgb,var(--mb-ink) 5%,transparent); border:1px solid transparent; }
      .mb-diy-search:focus-within { border-color:#2585ff9e; box-shadow:0 0 0 3px #2585ff1a; }
      .mb-app .mb-diy input[type=search] { flex:1; min-width:0; border:0; outline:none; box-shadow:none; background:none; padding:0; height:100%;
        color:var(--mb-ink); font:inherit; user-select:text; }
      .mb-diy input::placeholder { color:var(--mb-muted); opacity:.84; }
      .mb-diy-list { flex:1; min-height:0; overflow-y:auto; scrollbar-width:thin; overscroll-behavior:contain; padding:0 12px; }
      .mb-diy-list:empty { display:none; }
      .mb-diy-sheet > .mb-diy-empty { flex:1; min-height:0; padding-block:6px; }
      .mb-app .mb-diy button.mb-diy-option { display:flex; justify-content:flex-start; width:100%; gap:12px; padding:10px 12px;
        color:inherit; border:none; border-radius:14px; background:transparent; font:inherit; outline-offset:-2px; }
      .mb-app .mb-diy button.mb-diy-option:not([aria-selected=true]):hover { background:color-mix(in srgb,currentColor 4%,transparent); }
      .mb-app .mb-diy button.mb-diy-option[aria-selected=true] { background:color-mix(in srgb,#007aff 11%,transparent); color:var(--mb-ink); opacity:1; }
      .mb-diy-glyph { color:color-mix(in srgb,hsl(var(--tone) 78% 52%) 83%,var(--mb-ink)); background:color-mix(in srgb,currentColor 11%,transparent);
        display:grid; place-items:center; width:36px; height:36px; border-radius:11px; flex:none; }
      .mb-diy-name { min-width:0; flex:1; display:flex; flex-direction:column; align-items:stretch; gap:2px; }
      .mb-diy-name strong { font-weight:600; letter-spacing:-.15px; }
      .mb-app .mb-diy-name small { font-size:11.5px; }
      .mb-diy-default { padding:2px 7px; border-radius:8px; color:var(--blue); background:#007aff17; font-size:11px; font-weight:600; }
      .mb-diy-vision,.mb-diy-arrow { display:flex; color:var(--mb-muted); }
      .mb-diy-arrow { opacity:.45; }
      .mb-diy-option[aria-selected=true] .mb-diy-arrow { opacity:1; color:var(--blue); }
      .mb-diy-foot { display:flex; flex:none; justify-content:space-between; align-items:center; gap:6px; min-height:46px; margin-top:12px; padding:10px 22px;
        border-top:1px solid var(--mb-line); font-size:12px; color:var(--mb-muted); background:color-mix(in srgb,currentColor 2%,transparent); }
      .mb-diy-foot kbd { display:inline-block; font:12px/18px system-ui; margin-right:3px; text-align:center; min-width:20px; border-radius:5px;
        border:1px solid var(--mb-line); background:var(--surface); box-shadow:0 1px 1px #0000000d; }
      .mb-app .mb-diy-error { padding:6px 22px 10px; font-size:13px; }
      .mb-diy-empty { display:flex; justify-content:center; align-items:center; gap:10px; padding:36px 10px; color:var(--mb-muted); font-size:13px; }
      .mb-diy-spin { width:16px; height:16px; border-radius:50%; border:2px solid #2489ff38; border-top-color:var(--blue); animation:mb-diy-turn .8s linear infinite; }
      @keyframes mb-diy-turn { to { transform:rotate(360deg); } }
      @keyframes mb-diy-in { from { opacity:0; transform:translateY(7px) scale(.976); } }
      :root:not([data-mon-reduced-motion]) .mb-diy[open] { animation:mb-diy-in .2s cubic-bezier(.2,.76,.3,1); }
      @media (max-width:420px) { .mb-diy-vision,.mb-diy-foot span:last-child:not(:only-child) { display:none; }
        .mb-app .mb-diy button.mb-diy-option { gap:8px; padding-inline:8px; } .mb-diy-top { gap:10px; margin-inline:16px; } }
      .mb-nav { margin-bottom:12px; }
      .mb-nav .mb-choice { max-width:min(245px,75%); font-weight:600; }
      .mb-choice { min-width:0; max-width:100%; margin-top:4px; }
      .mb-choice.mb-compact { margin:0; }
      .mb-app .mb-choice button { width:100%; justify-content:space-between; gap:10px; border-radius:11px; background:var(--dsw-specific-input-major,transparent); }
      .mb-choice svg { flex:none; opacity:.66; }
      .mb-app .mb-choice button[aria-expanded=true] { border-color:var(--mb-edge); background:var(--mb-tint); }
      .mb-popup { box-sizing:border-box; margin:0; padding:0; position:fixed; inset:auto; border:1px solid var(--mb-line);
        border-radius:14px; color:var(--mb-ink); background:var(--dsw-alias-bg-base,Canvas); z-index:100;
        box-shadow:0 5px 26px #10293824; overflow-y:auto; overscroll-behavior:contain; }
      .mb-menu { padding:5px; }
      .mb-app.mb-actions { width:min(190px,calc(100vw - 12px)); max-height:calc(100vh - 12px); padding:5px; gap:2px; }
      .mb-app.mb-actions strong { padding:5px 10px; flex:none; color:var(--mb-muted); font-size:12px; }
      .mb-app.mb-actions button { flex:none; justify-content:flex-start; padding:7px 10px; border-color:transparent; }
      .mb-app.mb-confirm { margin:auto; width:min(400px,calc(100vw - 32px)); max-height:calc(100vh - 32px); overflow:auto;
        border-radius:17px; border:1px solid var(--mb-line); padding:22px; gap:13px; background:var(--dsw-alias-bg-base,Canvas);
        box-shadow:0 12px 54px #08161f32; }
      .mb-confirm::backdrop { background:#10212b69; }
      .mb-confirm [role=alert]:empty { display:none; }
      .mb-confirm .mb-row,.mb-chat .mb-history { justify-content:flex-end; }
      .mb-app.mb-confirm .mb-row button.mb-danger,.mb-app.mb-actions button.mb-danger { color:var(--dsw-alias-state-error-primary,#ce374b); }
      .mb-app .mb-history { flex:none; justify-content:flex-end; }
      .mb-progress { display:flex; align-items:center; gap:9px; flex:1 1 255px; min-width:0; padding:5px 11px;
        background:var(--mb-tint); border-radius:10px; font-size:12px; color:var(--mb-muted); }
      .mb-progress strong { color:var(--mb-ink); font-weight:600; min-width:0; }
      .mb-activity { font-size:12px; color:var(--mb-muted); border-left:2px solid currentColor; padding-left:10px; margin:6px 0; overflow-wrap:anywhere; }
      .mb-activity strong { color:var(--mb-ink); }
      .mb-activity summary { cursor:pointer; }
      .mb-activity ol { list-style:none; padding:0; margin:4px 0; max-height:200px; overflow:auto; }
      .mb-activity time { display:inline-block; min-width:5em; margin-right:5px; font-variant-numeric:tabular-nums; }
      .mb-progress .mb-elapsed { margin-left:auto; flex:none; font-variant-numeric:tabular-nums; }
      .mb-pulse { width:7px; height:7px; flex:none; border-radius:50%; background:#13a581; box-shadow:0 0 0 3px var(--mb-tint); }
      :root:not([data-mon-reduced-motion]) .mb-pulse { animation:mb-pulse 1.3s ease-in-out infinite; }
      @keyframes mb-pulse { 50% { opacity:.5; transform:scale(.78); } }
      .mb-app .mb-history button { padding:4px 11px; font-size:13px; border-radius:10px; }
      .mb-menu [role=option] { display:flex; gap:8px; justify-content:space-between; align-items:center; border-radius:9px;
        cursor:pointer; padding:8px 10px; overflow-wrap:anywhere; font:500 13px/1.55 system-ui,sans-serif; }
      .mb-menu [data-current=true] { background:var(--dsw-alias-interactive-bg-hover,var(--mb-tint)); }
      .mb-menu [aria-selected=true] { color:var(--dsw-alias-brand-primary,#10836b); background:var(--mb-tint); }
      .mb-menu .mb-check { flex:none; width:15px; height:15px; color:var(--dsw-alias-brand-primary,#10836b); }
      .mb-app .mb-onboard { margin:auto; width:min(100%,430px); padding:clamp(18px,4vw,36px); }
      .mb-model { flex-basis:210px !important; }
      .mb-nav button:not([aria-pressed=true]) { border-color:transparent; }
      .mb-app .mb-stack { display:flex; flex-direction:column; gap:13px; min-width:0; }
      .mb-card,.mb-compose { padding:16px; border:1px solid var(--mb-line); border-radius:15px; }
      .mb-card { background:color-mix(in srgb,currentColor 2%,transparent); }
      .mb-scroll { overflow:auto; padding:3px 6px 12px 3px; }
      .mb-full > :is(.mb-scroll,.mb-card,.mb-chat) { width:min(100%,820px); align-self:center; }
      .mb-chat { position:relative; flex:1; min-height:280px; display:flex; flex-direction:column; gap:10px;
        font-size:var(--dsh-content-font-size,14px); max-width:var(--dsh-composer-card-max-width,820px); }
      .mb-log { display:flex; flex-direction:column; gap:12px; overflow-y:auto; flex:1; padding:12px 4px 10px; user-select:text; }
      .mb-welcome { display:flex; flex-direction:column; align-items:center; margin:auto; gap:10px; }
      .mb-welcome h2 { margin-top:6px; }
      .mb-welcome p { margin-bottom:12px; font-size:14px; }
      .mb-welcome button { border-radius:18px; padding:8px 16px; }
      .mb-tabs { display:flex; padding:3px; border-radius:14px; background:color-mix(in srgb,currentColor 5%,transparent); }
      .mb-app .mb-nav .mb-tabs button { padding:5px 14px; border:none; border-radius:11px; color:var(--mb-muted); }
      .mb-app .mb-nav .mb-tabs button[aria-pressed=true] { color:var(--mb-ink); background:var(--dsw-alias-bg-base,Canvas); box-shadow:0 1px 5px #142b271a; }
      .mb-chat { container-type:inline-size; }
      .mb-log article { max-width:100%; width:100%; align-self:flex-start; flex:none; line-height:1.75; min-width:0; }
      .mb-log article.mb-bot { padding:0 8px 0 36px; }
      .mb-log article.mb-bot header { margin:0 0 4px -36px; gap:10px; font-size:13px; }
      .mb-log article footer { gap:2px; color:var(--mb-muted); margin-top:4px; }
      .mb-log article footer small { font-size:11px; margin-inline:4px; }
      .mb-app .mb-log article footer button { padding:4px; border:0; color:inherit; border-radius:7px; }
      .mb-log article footer svg { width:15px; height:15px; }
      .mb-log article.mb-you { max-width:82%; width:fit-content; align-self:flex-end; }
      .mb-you :is(footer,.mb-files) { justify-content:flex-end; }
      .mb-plain { white-space:pre-wrap; }
      .mb-you > .mb-plain:not(:empty) { background:var(--mb-tint); padding:9px 16px; border-radius:19px 19px 5px 19px; }
      .mb-app .mb-compose { flex:none; padding:7px 8px; border-radius:25px; border:1px solid var(--mb-line);
        box-shadow:0 3px 16px #1029380c,0 1px 3px #1029380a; background:var(--dsw-alias-bg-base,Canvas); }
      .mb-app .mb-compose:focus-within { border-color:#17a782a6; box-shadow:0 0 0 3px #13aa8013,0 5px 20px #032c2310; }
      .mb-chat .mb-tools { display:grid; grid-template-columns:32px 32px minmax(0,1fr) auto 34px; gap:4px; align-items:end; }
      .mb-app .mb-chat .mb-tools textarea { margin:0; resize:none; border:0; background:none; padding:6px; outline:none; min-height:34px; max-height:25vh; line-height:22px; }
      .mb-app .mb-tools > button { width:32px; height:32px; align-self:end; padding:0; margin-bottom:1px; border-radius:50%; border:0; }
      .mb-app .mb-tools > button:not(.mb-primary) { color:var(--mb-muted); }
      .mb-app .mb-tools > button.mb-primary { width:34px; height:34px; margin:0; background:#078465; color:white; }
      .mb-app .mb-tools > button.mb-primary:disabled { background:var(--mb-muted); opacity:.42; }
      .mb-chat .mb-tools .mb-choice { max-width:min(32cqw,220px); min-width:0; justify-self:end; }
      .mb-app .mb-tools .mb-choice button { border:0; color:var(--mb-muted); padding:0 9px; height:34px; font-size:12px; gap:4px; background:none; }
      .mb-compose > .mb-files { margin:4px 6px 6px; }
      @container (max-width:520px) {
        .mb-chat .mb-tools { grid-template-columns:32px 32px minmax(0,1fr) 34px; }
        .mb-chat .mb-tools textarea { grid-column:1/-1; grid-row:1; }
        .mb-chat .mb-tools .mb-choice { max-width:100%; }
      }
      .mb-app .mb-foot { text-align:center; font-size:11px; }
      .mb-files { display:flex; gap:6px; flex-wrap:wrap; max-height:22vh; overflow:auto; margin-bottom:6px; }
      .mb-chip { max-width:210px; background:var(--mb-tint); border-radius:10px; display:inline-flex; gap:6px; padding:5px 8px; align-items:center; font-size:12px; }
      .mb-chip img { width:38px; height:38px; object-fit:cover; border-radius:7px; }
      .mb-app .mb-chip button { border:none; padding:0 4px; font-size:16px; }
      .mb-app button.mb-thumb { padding:0; border:none; overflow:hidden; }
      .mb-thumb img { max-height:112px; max-width:168px; object-fit:contain; }
      .mb-lightbox { border:none; padding:0; border-radius:12px; margin:auto; }
      .mb-lightbox img { display:block; max-height:85vh; max-width:85vw; }
      .mb-lightbox::backdrop { background:#10212bad; }
      .mb-app button.mb-latest { align-self:center; border-radius:20px; padding:4px 15px; }
      .mb-drag::after { content:'松开以添加图片或文件'; inset:0; position:absolute; z-index:1; pointer-events:none; display:grid; place-items:center;
        background:color-mix(in srgb,var(--dsw-alias-bg-base,Canvas) 88%,transparent); border:2px dashed var(--mb-edge); border-radius:20px; }
      .mb-app .mb-task { flex:none; width:min(100%,480px); border-color:var(--mb-edge); margin-block:auto 0; }
      .mb-timing .mb-row { align-items:flex-end; }
      .mb-timing .mb-row label.mb-spacer:has(input[inputmode=numeric]) { flex-basis:100px; }
      .mb-timing .mb-frequency { display:flex; align-items:flex-start; gap:8px; border:1px solid var(--mb-edge);
        background:var(--mb-tint); border-radius:10px; padding:10px; cursor:pointer; line-height:1.6; font-size:13px; }
      .mb-timing .mb-frequency input { flex:none; margin:4px 0 0; accent-color:#118069; }
      .mb-crop { margin-top:16px; display:flex; flex-wrap:wrap; align-items:center; gap:20px; justify-content:center; }
      .mb-crop .mb-stack { flex:1 1 210px; }
      .mb-circle { border-radius:50%; width:min(218px,90%); aspect-ratio:1; outline:2px solid #34ab91;
        background:repeating-conic-gradient(#d8dadd 0% 25%,#fff 25% 50%) 50% / 14px 14px; }
      .mb-circle canvas { display:block; width:100%; height:100%; border-radius:50%; touch-action:none; cursor:grab; }
      .mb-circle canvas:active { cursor:grabbing; }
      @media (forced-colors:active) { .mb-app button[aria-pressed=true] { outline:2px solid Highlight; } }
    `;

    const handoffSwitches = [
      ['children', '子代理移植', '交接时，将未完成或未达标的分工按原编号移给新主，工作不中断。关闭后，分工留在旧主。'],
    ];
    const groups = [
      ['DSH 上下文压缩', [
        ['nativeCompactionBlocked', '禁止压缩', '默认开启。仅当会话或摘要使用 6.3 Astra 或 Gemini 4 Neon High 时禁止 DSH 压缩。关闭后，压缩阈值仍只对这两款模型生效。'],
      ]],
      ['会话与子代理', [
        ['blockNested63', '禁止 6.3 会话嵌套子代理', '默认开启。6.3 主会话可以直接派出子代理，但子代理不能再派下一级。使用 6.3 的子代理也不能继续下派。关闭后沿用 DSH 原有规则。'],
      ]],
      ['管家', [
        ['butler', 'Bot 管家', '关闭会停止管家和助手的问答、定时提醒与记忆整理。保留已有数据，错过的提醒不会补发。'],
      ]],
      ['本地会话历史', [
        ['manualDelete', '侧栏手动删除', '主会话删除需确认。右键子代理点「删除子代理」即停止并删除该分支，不再询问。'],
        ['autoCleanup', '自动删除旧会话', '保留当前和前一个会话。只永久删除同链中已核验、步数和用户轮数均达标的更早主会话。未达标或统计不明会保留。与手动删除独立。'],
      ]],
      ['Lite 轻量功能', [
        ['hideProductContext', '精简产品提示', '从后续模型请求中省略可选的 DSH 产品介绍与界面说明。'],
        ['compactSearch', '压缩搜索结果', '精简返回给模型的冗长搜索结果，减少上下文占用。'],
        ['localTools', '启用本机工具', 'Windows x64 版已内置 fd、fzf、rg、jq、bat、7-Zip 和 GitHub CLI，无需安装 Scoop。在本机 pwsh 运行 & $env:DSH_LITE help 查看用法。'],
        ['suppressBackgroundJobCompletion', '关闭后台任务成功通知', '不显示后台任务成功完成的桌面通知，不影响失败通知或任务本身。'],
        ['suppressBackgroundJobFailure', '关闭后台任务失败通知', '不显示后台任务失败的桌面通知。请自行查看任务结果。'],
      ]],
    ];
    const promptTypes = {
      prompt: ['通用', '普通会话、子代理和交接后的会话共用。保存后，从下一次模型请求起生效。'],
      swarmLead: ['蜂群主代理', '提供协同建议。主会话可直接查阅、修改、测试项目和更新目标。保存后，下次发送蜂群主代理提示时生效。'],
      swarmWorker: ['蜂群子代理', '仅在蜂群模式下发给新接到任务的本地子代理。保存后，下次委派时生效。'],
    };
    const moduleKeys = [...handoffSwitches, ...groups.flatMap(([, rows]) => rows)].map(([key]) => key);
    const numericLabels = { minimumSteps: '步数合格线', minimumTurns: '用户轮数至少', tokenLimit: '上下文触发交接线',
      handoffStepLimit: '步数交接线', nativeCompactionThreshold: '压缩阈值' };
    const numericKeys = Object.keys(numericLabels);
    const sameAutomation = (a, b) => ['mode', 'provider', 'model', 'tokenLimit', 'stepLimit'].every(key => a?.[key] === b?.[key]);
    function moduleStore(ctx) {
      const listeners = new Set();
      const managed = typeof ctx.effect === 'function' && typeof document !== 'undefined' && !!document.addEventListener;
      // 有生命周期的宿主先等服务端确认，再挂载会发请求的组件。旧壳仍能按需打开设置。
      let value = { values: managed ? {} : { butler: true, manualDelete: true, autoCleanup: true } };
      let dead = false, pending, timer, channel, unbind;
      function publish(patch) {
        value = { ...value, ...patch };
        for (const listener of listeners) listener();
      }
      async function send(payload) {
        const skipping = payload.action === 'dismissSetup';
        const writing = payload.action === 'update' || skipping;
        const patch = payload.patch ?? {};
        if (dead || (pending && (!writing || value.saving))) return;
        // 刚聚焦时的后台读取不能吞掉主动点击。写入仍带上用户看到的修订号。
        pending?.abort();
        const controller = pending = new AbortController();
        const timeout = setTimeout(() => controller.abort(), 12000);
        if (writing) publish({ saving: skipping ? 'setup' : Object.keys(patch)[0], error: '', note: '' });
        try {
          const response = await postJSON('api/mon-modules', payload, controller.signal);
          const data = await response.json().catch(() => null);
          if (dead || pending !== controller) return;
          controller.signal.throwIfAborted();
          const validValues = moduleKeys.every(key => typeof data?.values?.[key] === 'boolean' ||
            ((key === 'nativeCompactionBlocked' || key === 'blockNested63') && data?.values?.[key] === undefined));
          if (!Number.isSafeInteger(data?.revision) || !validValues) {
            if (response.status === 404 && value.revision == null) {
              publish({ values: { butler: true, manualDelete: true, autoCleanup: true } });
            }
            throw new Error(response.status === 404 ? outdated : '没有收到有效的模块状态，请刷新重试。');
          }
          const defaults = { ...(data.swarmPreview ?? data.swarmDefaults), prompt: data.defaultPrompt }, prompts = {};
          for (const key of Object.keys(promptTypes)) {
            if (typeof data.prompt === 'string' && typeof data[key] === 'string' && typeof defaults[key] === 'string') {
              prompts[key] = data.swarmPreview && !data.customPrompts?.includes(key) ? defaults[key] : data[key];
            }
          }
          const savingPrompt = writing && Object.keys(promptTypes).find(key => typeof patch[key] === 'string');
          const numeric = writing && numericKeys.find(key => Object.hasOwn(patch, key));
          const ok = response.ok && !data.fault && !data.error && (!savingPrompt || prompts[savingPrompt] === patch[savingPrompt]) &&
            (!numeric || data[numeric] === patch[numeric]) && (!patch.automation || sameAutomation(data.automation, patch.automation));
          publish({ revision: data.revision, values: data.values, status: data.status, unavailable: data.unavailable,
            needsSetup: data.needsSetup === true && !data.fault, updateStatus: data.updateStatus,
            automation: data.automation, automationDefaults: data.automationDefaults, resumeStatus: data.resumeStatus,
            compressionCount: data.compressionCount, compressionCounting: data.compressionCounting === true,
            resumeAvailable: data.resumeAvailable, minimumSteps: data.minimumSteps, minimumStepsDefault: data.minimumStepsDefault,
            minimumTurns: data.minimumTurns, minimumTurnsDefault: data.minimumTurnsDefault,
            nativeCompactionThreshold: data.nativeCompactionThreshold, nativeCompactionThresholdDefault: data.nativeCompactionThresholdDefault,
            tokenLimit: data.tokenLimit, handoffStepLimit: data.handoffStepLimit, limitDefaults: data.limitDefaults,
            prompts, promptDefaults: defaults, customPrompts: data.customPrompts ?? Object.keys(prompts).filter(key => prompts[key] !== defaults[key]),
            error: data.error || data.fault || (ok ? '' : '操作未确认，请刷新核对。'), stale: !!data.fault,
            note: ok && writing && !savingPrompt && !skipping ? (numeric ? numericLabels[numeric] + '已保存'
              : patch.automation ? '自动模式已保存' : '开关已保存') : '', promptSaved: ok && savingPrompt });
          if (ok && writing) channel?.postMessage('refresh');
        } catch (error) {
          if (!dead && pending === controller) publish({ stale: true, error: controller.signal.aborted ? '请求超时，请刷新核对，勿重复操作。' : error.message || '模块状态读取失败，请刷新。' });
        } finally {
          clearTimeout(timeout);
          if (pending === controller) pending = undefined;
          if (!dead && writing) publish({ saving: '' });
        }
      }
      const refresh = () => send({ action: 'status' });
      function visible() { if (document.visibilityState !== 'hidden') void refresh(); }
      function poll() {
        timer = setTimeout(() => { if (!dead) { visible(); poll(); } }, 30000);
      }
      if (managed) {
        try {
          channel = new window.BroadcastChannel('@local/dsh-auto-handoff:settings');
          channel.onmessage = () => { void refresh(); };
        } catch { /* 没有跨窗口通道时，仍能在聚焦或定时刷新时同步。 */ }
        unbind = onReturn(visible);
        void refresh(); poll();
      }
      return {
        refresh, subscribe(fn) { listeners.add(fn); return () => listeners.delete(fn); }, getSnapshot: () => value,
        enabled: key => !dead && value.values[key] === true,
        async finishSetup(next) {
          await send(next ? { action: 'update', revision: value.revision, patch: { automation: { ...next, mode: 'resume' } } }
            : { action: 'dismissSetup' });
          if (value.needsSetup) throw new Error(value.error || '设置尚未保存，请重试。');
        },
        update(key, next) {
          const current = key === 'automation' || numericKeys.includes(key) ? value[key]
            : Object.hasOwn(promptTypes, key) ? value.prompts?.[key] : value.values[key];
          const reset = value.customPrompts?.includes(key) && next === value.promptDefaults?.[key];
          const supported = typeof next === typeof current &&
            (!numericKeys.includes(key) || Number.isSafeInteger(next) && next >= 1);
          if (!value.stale && value.revision != null && supported && (next !== current || reset)) {
            return send({ action: 'update', revision: value.revision, patch: { [key]: next } });
          }
        },
        close() {
          dead = true; listeners.clear(); pending?.abort(); clearTimeout(timer); channel?.close();
          unbind?.();
        },
      };
    }

    const moduleStyle = `
      .mon-modules { --muted:var(--dsw-alias-label-secondary,inherit); --edge:var(--dsw-alias-border-l3,#87978e45);
        width:100%; max-width:760px; box-sizing:border-box; line-height:1.55; overflow-wrap:anywhere; padding:0 2px 24px; }
      .mon-modules header,.mon-modules label { display:flex; align-items:center; justify-content:space-between; gap:16px; }
      .mon-modules header { flex-wrap:wrap; gap:8px; }
      .mon-modules h3 { font-size:14px; font-weight:600; margin:22px 0 5px; }
      .mon-modules label { padding:12px 0; border-top:1px solid var(--edge); cursor:pointer; }
      .mon-modules small,.mon-modules p { display:block; font-size:12px; color:var(--muted); margin:4px 0; }
      .mon-modules .mon-state { margin:0 0 8px; padding:8px 12px; border-radius:8px; white-space:pre-wrap;
        background:color-mix(in srgb,currentColor 5%,transparent); }
      .mon-modules [role=alert] { color:var(--dsw-alias-state-error-primary,inherit); }
      .mon-modules button { background:transparent; font:inherit; color:inherit; border:1px solid var(--edge);
        border-radius:8px; padding:4px 12px; cursor:pointer; }
      .mon-modules .mon-prompt { margin:14px 0 20px; padding:14px; border:1px solid var(--edge); border-radius:12px; }
      .mon-modules .mon-prompt h3 { margin:0 0 6px; }
      .mon-prompt-types { display:flex; gap:4px; padding:3px; margin:10px 0; width:fit-content; max-width:100%; box-sizing:border-box;
        background:color-mix(in srgb,currentColor 5%,transparent); border-radius:10px; flex-wrap:wrap; }
      .mon-prompt-types button { border:1px solid transparent; font-size:13px; padding:5px 10px; }
      .mon-prompt-types button:hover { background:color-mix(in srgb,currentColor 6%,transparent); }
      .mon-prompt-types button[aria-pressed=true] { background:var(--dsw-alias-bg-base,Canvas); color:var(--dsw-alias-brand-primary,#097554);
        border-color:var(--edge); box-shadow:0 1px 3px #0001; font-weight:600; }
      .mon-prompt-types button[data-dirty]::after { content:' •'; color:var(--dsw-alias-brand-primary,#097554); }
      .mon-modules .mon-prompt textarea { display:block; box-sizing:border-box; width:100%; min-height:6em; resize:vertical;
        margin:10px 0; padding:10px 12px; font:inherit; line-height:1.6; color:inherit; user-select:text;
        background:var(--dsw-alias-bg-base,Canvas); border:1px solid var(--edge); border-radius:8px; }
      .mon-modules .mon-prompt-actions { display:flex; flex-wrap:wrap; align-items:center; justify-content:flex-end; gap:8px; }
      .mon-modules .mon-prompt-actions small { margin-right:auto; }
      .mon-modules button.mon-prompt-save { background:var(--dsw-alias-brand-primary,#097554); border-color:transparent; color:white; }
      .mon-step-setting { display:flex; align-items:center; flex-wrap:wrap; gap:8px; border-top:1px solid var(--edge); padding:12px 0; }
      .mon-step-setting label { border:0; padding:0; margin-right:auto; }
      .mon-step-setting input { box-sizing:border-box; width:7em; padding:4px 8px; border-radius:8px; font:inherit; color:inherit;
        background:var(--dsw-alias-bg-base,Canvas); border:1px solid var(--edge); }
      .mon-step-setting small { flex-basis:100%; margin:0; }
      .mon-qualification { padding-bottom:12px; }
      .mon-qualification summary { font-size:12px; cursor:pointer; color:var(--dsw-alias-brand-primary,#097554); }
      .mon-qualification p { margin:7px 0; }
      .mon-modules .mon-toggle { appearance:none; flex:none; width:38px; height:22px; border-radius:15px; margin:0;
        background:#828b90; border:1px solid transparent; display:grid; align-items:center; padding:2px; cursor:pointer; }
      .mon-modules .mon-toggle::before { content:''; width:16px; height:16px; border-radius:100%; background:white; }
      .mon-modules .mon-toggle:checked { background:var(--dsw-alias-brand-primary,#097554); }
      .mon-modules .mon-toggle:checked::before { justify-self:end; }
      .mon-automation { margin:18px 0; padding:14px; border:1px solid var(--edge); border-radius:12px; }
      .mon-automation h3 { margin:0 0 10px; }
      .mon-modes { display:flex; gap:5px; flex-wrap:wrap; margin-bottom:10px; }
      .mon-modes button { flex:1 1 auto; white-space:nowrap; }
      .mon-modes button[aria-pressed=true] { color:var(--dsw-alias-brand-primary,#097554); border-color:currentColor; font-weight:600; background:color-mix(in srgb,currentColor 8%,transparent); }
      .mon-automation .mon-model,.mon-resume-limits label { display:block; min-width:0; border:none; padding:8px 0 4px; font-size:13px; }
      .mon-automation select,.mon-resume-limits input { display:block; box-sizing:border-box; width:100%; margin-top:6px; padding:7px 8px; border:1px solid var(--edge); border-radius:8px; color:inherit; background:var(--dsw-alias-bg-base,Canvas); font:inherit; text-overflow:ellipsis; }
      .mon-resume-limits { display:grid; grid-template-columns:1fr auto 1fr; gap:10px; align-items:end; }
      .mon-resume-limits span { padding-bottom:12px; font-size:12px; color:var(--muted); }
      .mon-mode-actions { display:flex; flex-wrap:wrap; gap:8px; justify-content:flex-end; align-items:center; margin-top:12px; }
      .mon-mode-actions small { margin-right:auto; }
      .mon-modules :disabled { cursor:not-allowed; opacity:.56; }
      .mon-modules :focus-visible { outline:2px solid var(--dsw-alias-brand-primary,currentColor); outline-offset:3px; }
      @media (forced-colors:active) { .mon-modules .mon-toggle { appearance:auto; } .mon-modules .mon-toggle::before { content:none; } }
    `;
    // 桌面支持仅刷新界面。旧后台还会返回 Neon，不能把它当作可选的续接摘要模型。
    function excludedSummaryName(name) {
      if (typeof name !== 'string') return false;
      if (/(?:^|\D)6\.3(?!\d)/.test(name) && /astra/i.test(name)) return true;
      const text = name.normalize('NFKC');
      const neonWord = /(?:^|[^a-z])neon(?:high|medium|mid|low)?(?![a-z])/i;
      return neonWord.test(text) || neonWord.test(text.replace(/[a-z](?=[A-Z])|[A-Z](?=[A-Z][a-z])/g, '$& '));
    }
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
    // mon-first-setup:end
    async function loadSummaryOptions(signal) {
      const response = await postJSON('api/mon-modules', { action: 'resumeModels' }, signal);
      const result = await response.json();
      if (!response.ok || !Array.isArray(result.choices)) throw new Error(result.error || '模型目录读取失败');
      return result.choices.filter(row => !excludedSummaryName(row.model) && !excludedSummaryName(row.name));
    }
    const positiveLimit = n => Number.isSafeInteger(n) && n > 0;
    function AutomationSettings({ state, modules, waiting, children }) {
      const saved = state.automation;
      const [draft, setDraft] = React.useState(null);
      const [choices, setChoices] = React.useState(null);
      const [reload, setReload] = React.useState(0);
      const [error, setError] = React.useState('');
      const value = draft ?? saved, resume = value.mode === 'resume';
      const key = row => JSON.stringify([row.provider, row.model]);
      const dirty = !sameAutomation(value, saved);
      React.useEffect(() => { if (draft && !dirty) setDraft(null); }, [draft, dirty]);
      React.useEffect(() => {
        if (!resume) return;
        const controller = new AbortController();
        setChoices(null); setError('');
        loadSummaryOptions(controller.signal).then(rows => { if (!controller.signal.aborted) setChoices(rows); })
          .catch(e => { if (!controller.signal.aborted) setError(e.message); });
        return () => controller.abort();
      }, [resume, reload]);
      const polling = state.resumeStatus?.phase === 'running' || (resume && state.compressionCounting);
      React.useEffect(() => {
        if (!polling) return;
        const timer = setInterval(modules.refresh, 2500);
        return () => clearInterval(timer);
      }, [modules, polling]);
      function edit(patch) { setDraft({ ...value, ...patch }); }
      const selected = choices?.some(item => item.provider === value.provider && item.model === value.model);
      const valid = positiveLimit(value.tokenLimit) && positiveLimit(value.stepLimit);
      const number = (name, label) => h('label', null, label,
        h('input', { type: 'number', min: 1, step: 1, 'aria-label': label, value: value[name], disabled: waiting,
          'aria-invalid': !positiveLimit(value[name]), onChange: e => edit({ [name]: e.currentTarget.value === '' ? '' : Number(e.currentTarget.value) }) }));
      const last = state.resumeStatus;
      const outcome = { running: '正在生成摘要', done: '已续接', error: '未完成', cancelled: '已取消', empty: '没有可压缩的记录' };
      const modes = { resume: '自动续接', handoff: '自动交接', off: '全部关闭' };
      return h('section', { className: 'mon-automation', 'aria-label': '自动模式' },
        h('h3', null, '自动模式'),
        h('div', { className: 'mon-modes', role: 'group', 'aria-label': '选择自动模式' },
          ...Object.entries(modes).map(([mode, label]) => h('button', { key: mode, type: 'button', 'aria-pressed': value.mode === mode,
            disabled: waiting, onClick: () => setDraft({ ...saved, mode }) }, label))),
        h('p', null, resume ? '默认使用自动续接。6.3 Astra 主会话和各级子代理分别按自己的上下文和步数自动续接，共用下方的压缩模型和阈值。保留原编号、本地历史和父子关系，只更换上游会话键。底栏开关只控制当前主会话。'
          : value.mode === 'off' ? '不自动续接，也不自动交接。仍可使用「立即交接」。'
          : '自动交接为旧功能，保留使用，不再维护。6.3 Astra 和 gemini-4-neon-high 主会话的上下文或步数任一达到交接线，就交给新窗口。可在输入框旁单独关闭本会话的自动交接。'),
        value.mode === 'handoff' && children,
        resume && h(React.Fragment, null,
          h('label', { className: 'mon-model' }, '压缩模型', compressionHint(),
            h('select', { 'aria-label': '压缩模型', disabled: waiting || !choices?.length, value: selected ? key(value) : '',
              onChange: e => { const [provider, model] = JSON.parse(e.currentTarget.value); edit({ provider, model }); } },
              !selected && h('option', { value: '', disabled: true }, !choices ? '读取模型目录…' : value.model ? '原压缩模型不可用，请重新选择' : '请选择压缩模型'),
              ...(choices ?? []).map(item => h('option', { key: key(item), value: key(item) }, `${item.name} · ${item.provider} / ${item.model}`)))),
          compressionTotal(state.compressionCount),
          h('small', null, '可见对话和工具记录将发给所选模型生成摘要，续接后仍由 6.3 Astra 工作。'),
          h('div', { className: 'mon-resume-limits' }, number('tokenLimit', '续接上下文（tokens）'), h('span', null, '或'), number('stepLimit', '续接步数')),
          h('small', null, '任一项达到即在下一步发送前续接。首次设置的「续接轮数」即这里的续接步数，分别核对本段步数和待发送的助手消息条数。累计轮数、步数不清零。'),
          h('div', { className: 'mon-mode-actions' },
            h('button', { type: 'button', disabled: waiting, onClick: () => edit(state.automationDefaults) }, '恢复默认阈值'),
            h('button', { type: 'button', disabled: waiting, onClick: () => setReload(n => n + 1) }, '刷新模型')),
          (!state.resumeAvailable || error || !valid || choices?.length === 0) && h('p', { role: 'alert' },
            !state.resumeAvailable ? '当前宿主没有可用的续接服务。' : error || (!valid ? '两个阈值均须为正整数。' : '没有可用的压缩模型。请选择 6.3 Astra 和 Neon 以外的文本模型。')),
          last && h('p', { role: last.phase === 'error' ? 'alert' : 'status' }, `最近一次 · ${new Date(last.time).toLocaleString()} · ${last.tokens.toLocaleString()} tokens / 本段 ${last.steps} 步${last.totalSteps == null ? '' : ` / 累计 ${last.turns} 轮 ${last.totalSteps} 步`} · ${outcome[last.phase]}`, last.error && `：${last.error}`)),
        value.mode !== 'off' && h(GlowSettings, { target: value.mode, minimum: state.minimumSteps }),
        h('div', { className: 'mon-mode-actions' },
          h('small', { role: 'status' }, `当前：${modes[saved.mode]}`, dirty && ' · 尚未保存'),
          dirty && h('button', { type: 'button', disabled: waiting, onClick: () => setDraft(null) }, '撤销更改'),
          h('button', { type: 'button', className: 'mon-prompt-save', disabled: waiting || (!dirty && !state.needsSetup) || (resume && (!valid || !selected || !state.resumeAvailable)),
            onClick: () => { void modules.update('automation', { ...value }); } }, '保存自动模式')));
    }

    function ModuleSettings({ modules }) {
      const state = React.useSyncExternalStore(modules.subscribe, modules.getSnapshot);
      const [confirm, setConfirm] = React.useState(null);
      const [promptKey, selectPrompt] = React.useState('prompt');
      const [drafts, setDrafts] = React.useState({});
      React.useEffect(() => { void modules.refresh(); }, [modules]);
      React.useEffect(() => {
        if (!['pending', 'checking', 'downloading'].includes(state.updateStatus?.phase)) return;
        const timer = setInterval(modules.refresh, 2500);
        return () => clearInterval(timer);
      }, [modules, state.updateStatus?.phase]);
      // 按角色保留草稿。只有对应原文已保存，或用户主动载入，才移除该段草稿。
      React.useEffect(() => {
        const saved = Object.keys(drafts).filter(key => drafts[key].reset
          ? !state.customPrompts?.includes(key) : drafts[key].text === state.prompts?.[key]);
        if (!saved.length) return;
        const next = { ...drafts };
        for (const key of saved) delete next[key];
        setDrafts(next);
      }, [drafts, state.prompts, state.customPrompts]);
      const waiting = state.revision == null || state.stale || !!state.saving;
      const minimum = state.minimumSteps ?? defaultSteps;
      const [stepDraft, setStepDraft] = React.useState(null);
      React.useEffect(() => {
        if (stepDraft !== null && Number(stepDraft) === minimum) setStepDraft(null);
      }, [minimum, stepDraft]);
      const step = 'minimumSteps';
      const minimumTurns = state.minimumTurns ?? 1;
      const [limitDrafts, setLimitDrafts] = React.useState({});
      React.useEffect(() => {
        // 本窗口已保存或其他窗口改了同一项：不能让旧草稿在值恢复时再次出现。
        const expired = Object.keys(limitDrafts).filter(key => limitDrafts[key].base !== state[key]);
        if (!expired.length) return;
        const next = { ...limitDrafts };
        for (const key of expired) delete next[key];
        setLimitDrafts(next);
      }, [limitDrafts, state]);
      function limitEditor(key, label, unit) {
        const steps = key === step, floor = key === 'minimumTurns', compression = key === 'nativeCompactionThreshold';
        const current = state[key], original = steps ? state.minimumStepsDefault ?? defaultSteps
          : floor || compression ? state[key + 'Default'] : state.limitDefaults?.[key];
        if (steps ? current == null : ![current, original].every(positiveLimit)) return null;
        const draft = limitDrafts[key], id = steps ? 'mon-minimum-steps' : 'mon-' + key, hintId = steps ? 'mon-step-hint' : id + '-hint';
        const value = steps ? stepDraft ?? String(minimum) : draft?.base === current ? draft.value : String(current);
        const n = Number(value), valid = positiveLimit(n);
        const edit = steps ? setStepDraft : value => setLimitDrafts(prev => ({ ...prev, [key]: { base: current, value } }));
        const save = async () => {
          if (waiting || !valid || n === current) return;
          await modules.update(key, n);
          if (!steps && modules.getSnapshot()[key] === n) setLimitDrafts(prev => {
            if (prev[key] !== draft) return prev;
            const next = { ...prev };
            delete next[key];
            return next;
          });
        };
        const display = n => `${n} ${unit}`;
        const hint = floor ? `主会话和每个子代理分别达到至少 ${minimum} 步且至少 ${minimumTurns} 轮才合格。每个会话独立统计，步数、轮数不能跨会话相加，不计继承历史。`
          : compression ? '仅当会话或摘要使用 6.3 Astra 或 Gemini 4 Neon High 时，当前会话达到此值才允许 DSH 压缩；读数不可用时仍阻止。其他模型沿用 DSH 原生规则。此值不主动触发压缩，也不改变自动模式的阈值。'
          : key === 'handoffStepLimit' ? '主会话达到此步数即可自动交接，与续接步数及步数合格线相互独立。'
          : `开启自动交接的主会话在当前上下文达到此值时交接，不改变合格标准。`;
        return h('div', { className: 'mon-step-setting' },
          h('label', { htmlFor: id }, label),
          h('input', { id, type: 'number', min: 1, step: 1, value, 'aria-label': label,
            'aria-invalid': !valid, 'aria-describedby': hintId, disabled: !!waiting,
            onChange: e => edit(e.currentTarget.value),
            onKeyDown: e => { if (e.key === 'Enter') { e.preventDefault(); save(); } } }),
          h('button', { type: 'button', className: 'mon-prompt-save', disabled: !!waiting || !valid || n === current,
            onClick: save }, '保存' + label),
          h('button', { type: 'button', disabled: !!waiting || ((steps ? stepDraft === null : n === original) && current === original),
            onClick: () => { edit(steps ? null : String(current)); if (current !== original) void modules.update(key, original); } }, '恢复默认' + label),
          h('small', { id: hintId, role: valid ? undefined : 'alert' }, steps
            ? valid ? `当前 ${minimum} 步，默认 ${original} 步。用于主会话和子代理达标、移植、自动清理与红绿框，不触发自动交接。` : '请输入大于 0 的整数步数。'
            : valid ? `当前${display(current)}，默认${display(original)}。${hint}`
              : floor ? '用户轮数至少 1 轮，请填写正整数。' : '请输入大于 0 的安全整数。'));
      }
      function promptEditor() {
        if (state.revision == null) return null;
        const saved = state.prompts?.[promptKey], original = state.promptDefaults?.[promptKey];
        const supported = typeof saved === 'string' && typeof original === 'string';
        const custom = state.customPrompts?.includes(promptKey);
        const draft = drafts[promptKey], text = draft?.reset ? original : draft?.text ?? saved ?? '';
        const dirty = draft?.reset ? custom : text !== saved;
        const changedElsewhere = supported && dirty && draft?.base !== saved;
        const saving = state.saving === promptKey;
        function edit(text, reset = false) { setDrafts({ ...drafts, [promptKey]: { text, reset, base: draft?.base ?? saved } }); }
        const keys = Object.keys(promptTypes).filter(key => key === 'prompt' || typeof state.prompts?.[key] === 'string' || drafts[key] || key === promptKey);
        return h('section', { className: 'mon-prompt' },
          h('h3', null, '自定义提示词'),
          h('p', null, '三类提示词（含默认和自定义）只对 6.3 Astra 和 gemini-4-neon-high 生效。主会话和子代理分别按各自模型判断。'),
          h('p', null, '蜂群主代理和子代理提示词仅在「自动交接」模式下开启蜂群后生效。「自动续接」和「全部关闭」保留已保存的内容，不发送这两段，也不自动催停或催子代理补步。通用提示词不受自动模式影响。'),
          keys.length > 1 && h('div', { className:'mon-prompt-types', role:'group', 'aria-label':'提示词类型' },
            ...keys.map(key => h('button', { key, type:'button', 'aria-pressed':key === promptKey,
              'data-dirty':drafts[key] ? '' : undefined, onClick:() => selectPrompt(key) }, promptTypes[key][0]))),
          !supported && h('p', null, '当前后台不支持自定义提示词，请更新插件后台后刷新状态。'),
          (supported || draft) && h(React.Fragment, null,
            h('p', null, promptTypes[promptKey][1]),
            h('p', null, '仅保存当前分类。留空保存则不追加这段提示词，恢复默认后也需点击保存。'),
            h('textarea', { key:promptKey, 'aria-label': '自定义提示词', rows: 6, value: text, readOnly: !supported || saving,
              placeholder: '可输入多行提示词', onChange: event => edit(event.currentTarget.value) }),
            changedElsewhere && h('p', { role: 'alert' }, '提示词已在别处更新。已保留你的草稿，保存将覆盖最新内容。'),
            h('div', { className: 'mon-prompt-actions' },
              h('small', { role: 'status' }, saving ? '正在保存…' : dirty ? '尚未保存'
                : state.promptSaved === promptKey && !state.error ? (text ? '提示词已保存' : '已保存，不追加提示词')
                : !text ? '当前不追加提示词' : promptKey !== 'prompt' && state.automation?.mode !== 'handoff'
                  ? '当前模式不发送蜂群提示词' : custom ? '当前使用自定义提示词' : '当前使用默认提示词'),
              changedElsewhere && h('button', { type:'button', disabled:!!waiting, onClick:() => edit(saved) }, '载入最新内容'),
              h('button', { type:'button', disabled:!supported || waiting || draft?.reset || (!custom && text === original),
                onClick:() => edit(original, true) }, '恢复默认'),
              h('button', { type:'button', className:'mon-prompt-save', disabled:!supported || waiting || !dirty,
                onClick:() => { void modules.update(promptKey, text); } }, '保存'))));
      }
      function info(key) {
        const message = state.status?.[key]?.message;
        return message && h('p', { className: 'mon-state' }, key === 'autoCleanup' ? '清理状态：' : '', message);
      }
      function row([key, title, hint]) {
        if (typeof state.values[key] !== 'boolean') return null;
        const checked = state.values[key] === true;
        const locked = waiting || (!checked && state.unavailable?.includes(key));
        const approve = key === 'autoCleanup' && !checked && confirm === state.revision && !locked;
        function change(event) {
          const next = event.currentTarget.checked;
          if (key === 'autoCleanup' && next) return setConfirm(state.revision);
          setConfirm(null); void modules.update(key, next);
        }
        return h('div', { key },
          h('label', null, h('span', null, title, h('small', null, hint)),
            h('input', { className: 'mon-toggle', type: 'checkbox', role: 'switch', 'aria-label': title,
              checked, disabled: !!locked, onChange: change })),
          key === 'nativeCompactionBlocked' && !checked && limitEditor('nativeCompactionThreshold', '压缩阈值', 'tokens'),
          approve && h('div', { className: 'mon-state' },
            h('p', { role: 'alert' }, '开启后，符合条件的旧历史将被永久删除。请先备份或置顶重要会话。'),
            h('button', { type: 'button', onClick: () => setConfirm(null) }, '取消'), ' ',
            h('button', { type: 'button', onClick: () => { setConfirm(null); void modules.update(key, true); } }, '确认开启自动删除')),
          info(key));
      }
      return h('section', { className: 'mon-modules', 'aria-label': '老Mon 模块' },
        h('style', null, moduleStyle),
        h('header', null, h('strong', null, '模块设置'),
          h('span', { role: 'status' }, state.saving && !Object.hasOwn(promptTypes, state.saving) ? '正在保存…'
            : state.revision == null && !state.error ? '正在读取…' : state.note),
          h('button', { type: 'button', disabled: !!state.saving, onClick: modules.refresh }, '刷新状态')),
        state.error && h('p', { role: 'alert' }, state.error),
        h(UpdateStatus, { status: state.updateStatus }),
        info('startup'),
        promptEditor(),
        h('strong', null, '功能开关'),
        h('p', null, '开关自动保存；自动模式与数值需点击保存。绿框和「减少动态」只影响本机显示，其他设置对当前 DSH 服务的所有窗口生效。'),
        ...groups.map(([label, rows]) => {
          const shared = label === '会话与子代理';
          return h('div', { key: label },
            shared && state.automation && h(AutomationSettings, { state, modules, waiting },
              h(React.Fragment, null, limitEditor('tokenLimit', '上下文触发交接线', 'tokens'),
                limitEditor('handoffStepLimit', '步数交接线', '步'), ...handoffSwitches.map(row))),
            h('h3', null, label),
            shared && limitEditor(step, numericLabels[step], '步'), shared && limitEditor('minimumTurns', '用户轮数至少', '轮'),
            shared && h('details', { className: 'mon-qualification' }, h('summary', null, '为什么主会话合格了，侧栏还有红框或红绿交替？'),
              h('p', null, '侧栏只给 6.3 Astra 和 gemini-4-neon-high 的主会话加框。主会话或任一直系子代理结束后未达标，主会话行就会红绿交替。首次请求失败且从未收到模型响应的会话不计入核验。'),
              h('p', null, '鼠标悬停在红绿交替的行上，或用键盘聚焦该行，可查看谁没达标、各自还差几步或几轮。同名子代理用短 ID 区分。'),
              h('p', null, `达标按累计步数和轮数核验。自动续接时，括号内和常规边框看本段步数；其他模式下，常规边框看累计步数。0–${minimum} 步显示红框，第 ${minimum + 1} 步起按偏好显示绿框。`),
              h('p', null, '修改后会重新检查已有会话，蜂群核验和自动删除旧会话使用新标准。自定义和留空的提示词保留，自动交接条件不变。')),
            ...rows.map(row), shared && h(GlowSettings, { minimum, target: 'sidebar' }), shared && h(MotionSettings),
            label === 'Lite 轻量功能' && info('lite'));
        }));
    }

    // 由宿主按设置页 id 取图标。旧版没有声明图标插槽时沿用原生样式。
    function sectionIcon({ size = 16, active }, ...parts) {
      return h('svg', { width: size, height: size, viewBox: '0 0 24 24', 'aria-hidden': true, focusable: false,
        fill: 'none', stroke: 'currentColor', strokeWidth: active ? 2.1 : 1.8, strokeLinecap: 'round', strokeLinejoin: 'round' }, ...parts);
    }
    function ModulesIcon(props) {
      return sectionIcon(props, ...[3, 14].flatMap(x => [3, 14].map(y => h('rect', { x, y, width: 7, height: 7, rx: 1.6 }))));
    }
    function ButlerIcon(props) {
      return sectionIcon(props, h('rect', { x: 4, y: 7, width: 16, height: 13, rx: 4 }),
        h('path', { d: 'M12 7V3m-2 0h4M2 12v3m20-3v3M9 12v2m6-2v2' }));
    }

    function AskButler({ store, sessionId, displayTitle, useMenuOpenState }) {
      const [, setOpen] = useMenuOpenState();
      const saving = React.useSyncExternalStore(store.subscribe, () => store.getSnapshot().saving);
      return h('button', { type: 'button', role: 'menuitem', className: 'dsh-ah-trash dsh-ah-menu mon-ask', disabled: saving,
        title: '打开专属助手。提问时才将此会话的对话摘录发送给主管家模型。',
        onClick(event) {
          event.stopPropagation(); setOpen(false);
          void store.openSource(sessionId, displayTitle);
        },
      }, h('svg', { width: 16, height: 16, viewBox: '0 0 24 24', fill: 'none', stroke: 'currentColor', strokeWidth: 1.7,
        strokeLinecap: 'round', strokeLinejoin: 'round', 'aria-hidden': true },
        h('path', { d: 'M5 3h14a2 2 0 0 1 2 2v11a2 2 0 0 1-2 2H9l-6 4V5a2 2 0 0 1 2-2ZM9.6 8a2.5 2.5 0 1 1 3.6 2.2Q12 11 12 12m0 3h.01' })), '询问管家');
    }

    function installBotUI(ctx, modules, store) {
      let running = modules.enabled('butler');
      const unsubscribe = modules.subscribe(() => {
        const next = modules.enabled('butler');
        if (running && !next) {
          store.stop();
          if (ctx.layout.panelInfo.getSnapshot().activePanelId === botKey) store.back();
        }
        running = next;
      });
      for (const [options, Entry] of [
        [{ name: 'main', key: botKey }, BotPanel],
        [{ name: 'sidebar.panellist', id: botKey, order: 9800, label: 'Bot 管家' }, BotEntry],
        [{ name: 'sidebar.workspaces.session.menu.item', id: botKey + '.ask', order: 520 }, AskButler],
        [{ name: 'settings.section', id: botKey, order: 560, label: 'Bot 管家' }, BotPanel],
        [{ name: 'settings.section.icon', id: botKey, order: 560 }, ButlerIcon],
      ]) {
        function Content(props) {
          return React.useSyncExternalStore(modules.subscribe, () => modules.enabled('butler')) ? h(Entry, props) : null;
        }
        ctx.slots.inject(options.name, () => {
          let dispose, registered = false;
          function sync() {
            if (modules.enabled('butler')) {
              if (registered) return;
              dispose = ctx.slots.register({ ...options, inject: () => ({ store, settingsOnly: options.name === 'settings.section' }) }, Content);
              registered = true;
            } else if (typeof dispose === 'function') {
              dispose(); dispose = undefined; registered = false;
            }
          }
          sync();
          const off = modules.subscribe(sync);
          return () => { off(); if (typeof dispose === 'function') dispose(); };
        });
      }
      // 不为每行发请求。仅当某个已关联的来源从现有目录消失时，向后台复核一次。
      const list = ctx.sessions?.list;
      let known = list?.getSnapshot?.()?.byId;
      const unwatch = list?.subscribe?.(() => {
        const previous = known;
        known = list.getSnapshot()?.byId;
        if (!running || !known || !previous || known === previous) return;
        const { data, roster } = store.getSnapshot();
        const missing = id => id && previous[id] && !known[id];
        if ((data?.bots || roster)?.some(b => missing(b.source?.id) || missing(b.link?.id))) {
          void store.refresh();
        }
      });
      return () => { unwatch?.(); unsubscribe(); store.stop(); };
    }

    // 工作区树行以行键为准。仅无键旧壳借本行插槽确认身份；聊天、标题等处的 data-session-id 不是会话行。
    const rowBoundary = '[role=treeitem],[data-row-key]';
    function sessionRowTarget(row, list) {
      if (!row?.isConnected || row.closest('[inert],[aria-hidden=true]')) return;
      const key = row.getAttribute('data-row-key');
      let sessionId;
      if (key !== null) {
        if (!row.matches('[role=treeitem]') || !key.startsWith('session:')) return;
        sessionId = key.slice(8);
      } else if (row.matches('[role=treeitem][data-session-id][aria-selected]') && row.closest('[role=tree]')) {
        sessionId = row.dataset.sessionId;
      } else {
        const marker = row.querySelector('template[data-mon-session]');
        if (!marker || marker.closest(`${rowBoundary},[data-session-id]`) !== row) return;
        sessionId = marker.dataset.monSession;
      }
      if (!sessionId || sessionId.trim() !== sessionId || (row.hasAttribute('data-session-id') && row.dataset.sessionId !== sessionId)) return;
      const byId = list?.getSnapshot()?.byId;
      const summary = byId && Object.hasOwn(byId, sessionId) && byId[sessionId];
      if (!summary || (summary.id != null && summary.id !== sessionId)) return;
      return { sessionId, displayTitle: summary.title?.trim() ?? summary.displayTitle?.trim() ?? '', blank: !!summary.blank };
    }

    function installSessionMenus(ctx, modules, store, deletion) {
      const list = ctx.sessions?.list, opener = '@local/dsh-auto-handoff:workspace-session';
      let dismiss;
      // Cordis 的可选服务不能列入必需 inject，也不能直接读取未注入的属性。
      function nativeMenus() {
        try { return typeof ctx.get === 'function' ? ctx.get('contextMenus') : ctx.contextMenus; }
        catch { return undefined; }
      }
      function openRowMenu(event) {
        const target = event.target;
        if (!target?.closest || target.closest('input,textarea,select,[contenteditable]:not([contenteditable=false]),[role=textbox],[role=menu],[data-context-menu],.mb-seat,.mb-app')) return;
        const row = target.closest(rowBoundary) || target.closest('[data-session-id]');
        const session = sessionRowTarget(row, list);
        if (!session) return;
        // 即使宿主提前禁止了浏览器菜单也要处理；不再让 React 行处理器把同一次打开切换成关闭。
        event.preventDefault();
        event.stopImmediatePropagation();
        dismiss?.();
        let point = { x: event.clientX, y: event.clientY };
        if (event.button !== 2 && !point.x && !point.y) {
          const rect = row.getBoundingClientRect();
          point = { x: rect.left, y: rect.bottom };
        }
        const { sessionId, displayTitle, blank } = session;
        const menus = nativeMenus();
        try {
          const kinds = menus?.registeredKinds?.getSnapshot?.();
          if (!blank && typeof menus?.open === 'function' && (!kinds || kinds.includes('session'))) {
            // 显式 opener 走 show 而非同处 4px 内的手势 toggle。active 在解析菜单项前同步发布。
            const result = menus.open({ kind: 'session', value: { sessionId, displayTitle } }, point, { opener });
            const active = menus.active?.getSnapshot?.();
            if (result !== false && (active === undefined || (active?.kind === 'session' && active.value.sessionId === sessionId))) return;
          }
        } catch { /* 无共享服务、宿主卸载中或拒绝打开时仍提供本地操作。 */ }
        // 右键不会触发宿主的左键外点收起；切到空白行等本地菜单前先收起原弹层。
        try { if (menus?.active?.getSnapshot?.()) menus.close?.(); } catch { /* 已卸载 */ }
        dismiss = localSessionMenu(row, session, point, ctx, modules, store, deletion, () => { dismiss = undefined; });
      }
      const stop = installChildMenus(ctx, modules, openRowMenu);
      return () => {
        stop();
        dismiss?.();
        const menus = nativeMenus();
        try { if (menus?.opener?.getSnapshot?.() === opener) menus.close?.(); } catch { /* 服务先行卸载 */ }
      };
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

    // 旧壳「…」绑定的是另一套行内菜单，保留给用户直接点，不模拟点按任何行控件。
    function localSessionMenu(row, session, point, ctx, modules, store, deletion, onClose) {
      const { sessionId, displayTitle, blank } = session;
      const list = ctx.sessions.list;
      const canAsk = !blank && modules.enabled('butler'), canDelete = modules.enabled('manualDelete');
      function current() {
        const next = sessionRowTarget(row, list);
        return next?.sessionId === sessionId && next.blank === blank && next.displayTitle === displayTitle;
      }
      const title = displayTitle || (blank ? '新会话' : sessionId);
      return popupMenu(row, point, title, '会话操作：' + (displayTitle || sessionId), current, onClose, ({ add, close, notice, position, signal }) => {
        if (typeof ctx.uiWorkspace.openSession === 'function' && !row.hasAttribute('aria-description')) {
          add('打开会话', async () => {
            try { await ctx.uiWorkspace.openSession(sessionId); close(); }
            catch { notice.textContent = '未能打开会话，请刷新列表后重试。'; position(); }
          });
        }
        add('复制会话 ID', async () => {
          try { await navigator.clipboard.writeText(sessionId); close(true); }
          catch { notice.textContent = '请手动复制：' + sessionId; position(); }
        });
        let offSaving;
        if (canAsk) {
          const ask = add('询问管家', () => {
            close(true);
            if (modules.enabled('butler') && !store.getSnapshot().saving) void store.openSource(sessionId, displayTitle);
          });
          const update = () => { ask.disabled = !!store.getSnapshot().saving; };
          update(); offSaving = store.subscribe(update);
        }
        if (canDelete) add('删除会话', () => {
          close(true);
          if (modules.enabled('manualDelete')) void deletion.open(sessionId, displayTitle);
        }).className = 'mon-delete';
        const checkRow = () => { if (!current()) close(); };
        const offList = list.subscribe?.(checkRow);
        if (typeof MutationObserver === 'function') {
          const observer = new MutationObserver(checkRow);
          observer.observe(row, { attributes: true, attributeFilter: ['data-row-key', 'data-session-id'] });
          if (row.parentElement) observer.observe(row.parentElement, { childList: true });
          signal.addEventListener('abort', () => observer.disconnect(), { once: true });
        }
        const offModules = modules.subscribe(() => {
          if ((!blank && modules.enabled('butler') !== canAsk) || modules.enabled('manualDelete') !== canDelete) close();
        });
        return () => { offList?.(); offModules(); offSaving?.(); };
      });
    }

    function popupMenu(row, point, title, label, current, onClose, setup, container = document.body) {
      const previous = document.activeElement;
      const node = botElement('div', 'dsh-ah-session-menu');
      const notice = botElement('small', '');
      const controller = new AbortController(), { signal } = controller;
      const capture = { capture: true, signal };
      node.setAttribute('role', 'menu');
      node.setAttribute('aria-label', label);
      notice.setAttribute('role', 'status');
      node.append(botElement('style', '', sessionMenuStyle), botElement('strong', '', title));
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
        const button = botElement('button', '', label);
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
        channel = new window.BroadcastChannel('@local/dsh-auto-handoff:deleted-children');
        channel.onmessage = event => receive(event.data);
      }
      async function remove(sessionId, title) {
        if (pending.has(sessionId)) return;
        clearAlert();
        const controller = new AbortController();
        pending.set(sessionId, controller);
        try {
          const response = await postJSON('api/auto-handoff-delete', { action: 'deleteSubagent', sessionId }, controller.signal);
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
          alert = botElement('div', 'mon-child-delete-error', `${title}：${error.message || error}`);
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

    // 菜单项会随菜单关闭而卸载。确认目标和错误提示由 shell.overlay 持有，互不覆盖。
    function deletionService(ctx, modules) {
      let state = null, dismiss;
      const listeners = new Set(), pending = new Map();
      function publish(target, notice) {
        if (state?.target === target && state?.notice === notice) return;
        state = target || notice ? { target, notice } : null;
        for (const listener of listeners) listener();
      }
      function open(sessionId, title) {
        if (!modules.enabled('manualDelete') || !sessionId || pending.has(sessionId)) return;
        publish({ sessionId, title: title || sessionId });
      }
      async function confirm() {
        if (!state?.target || !modules.enabled('manualDelete')) return;
        const { sessionId, title } = state.target;
        publish(null, state.notice);
        const controller = new AbortController();
        pending.set(sessionId, controller);
        const timeout = setTimeout(() => controller.abort(), 20000);
        try {
          const response = await postJSON('api/auto-handoff-delete', { sessionId, confirm: true }, controller.signal);
          const data = await response.json().catch(() => null);
          if (pending.get(sessionId) !== controller) return;
          controller.signal.throwIfAborted();
          if (!response.ok) throw new Error(data?.error || `操作失败（HTTP ${response.status}）`);
          if (data?.ok !== true || !Array.isArray(data.removed) || !data.removed.includes(sessionId)
              || data.removed.some(id => typeof id !== 'string' || !id)) {
            throw new Error('未收到有效删除结果，请刷新会话列表核对。');
          }
          for (const id of new Set(data.removed)) ctx.sessions.handleSessionRemoved(id);
        } catch (error) {
          if (pending.get(sessionId) !== controller) return;
          const message = controller.signal.aborted ? '请求超时，请刷新会话列表核对。' : String(error?.message || error);
          publish(state?.target, { title, error: message });
          clearTimeout(dismiss);
          dismiss = setTimeout(() => publish(state?.target), 5000);
        } finally {
          clearTimeout(timeout);
          if (pending.get(sessionId) === controller) pending.delete(sessionId);
        }
      }
      function reset() {
        clearTimeout(dismiss);
        for (const controller of pending.values()) controller.abort();
        pending.clear();
        publish(null);
      }
      return {
        getSnapshot: () => state,
        subscribe(fn) { listeners.add(fn); return () => listeners.delete(fn); },
        open, confirm, cancel: () => publish(null, state?.notice), reset,
      };
    }

    // 原生标题栏 deriveAncestry 只沿 byId[id].parentId 走；projectList 遇到已有
    // 摘要时不会用新目录覆盖 parentId。发布前只校正已确认移植的那条直系边。
    // 切换主视图会先留用新会话、再释放旧会话。两次发布常只换 byId，投影字典不变。
    const directoryIndexes = new WeakMap();
    function directories(projections) {
      const saved = directoryIndexes.get(projections);
      if (saved) return saved;
      const index = { catalogs: [], transfers: [] };
      if (!projections) return index;
      for (const id in projections) {
        const values = projections[id].values;
        if (values?.subagentCatalog?.length) index.catalogs.push(id);
        if (values?.monTransferredChildren?.length) index.transfers.push(id);
      }
      directoryIndexes.set(projections, index);
      return index;
    }
    function installTransferredParents(sessions) {
      const { list, manager } = sessions ?? {};
      if (!list?.set || !list.getSnapshot) return () => {};
      const set = list.set, resolve = manager?.resolveTarget;
      const ownResolver = manager && Object.hasOwn(manager, 'resolveTarget');
      const filtered = new WeakMap(), catalogsById = new WeakMap();
      function lookup(catalog, id, time) {
        if (!catalog?.length) return;
        let index = catalogsById.get(catalog);
        if (!index) {
          index = Map.groupBy(catalog, entry => entry.id);
          catalogsById.set(catalog, index);
        }
        const entries = index.get(id);
        return arguments.length === 2 ? entries?.[0] : entries?.find(c => c.createdAt === time);
      }
      let moved = new Map();

      function project(state) {
        const { byId, projectionsBySession: projections } = state;
        const { transfers } = directories(projections);
        if (!transfers.length) { moved.clear(); return state; }
        const links = new Map();
        for (const parentId of transfers) {
          const values = projections[parentId].values;
          for (const { id, createdAt, parents } of values.monTransferredChildren) {
            const row = byId[id];
            if (row?.origin !== 'subagent' || (row.parentId !== parentId && !parents.includes(row.parentId))) continue;
            // 旧父投影可能仍在，连续移植按票据父链选最新一代，不看目录枚举顺序。
            if (links.get(id)?.parents.length >= parents.length) continue;
            const child = lookup(values.subagentCatalog, id, createdAt);
            if (!child || child.mode === 'external') continue;
            const previous = lookup(projections[row.parentId]?.values.subagentCatalog, id);
            if (previous && previous.createdAt !== createdAt) continue;
            links.set(id, { createdAt, parents, address: { childSessionId: id, parentSessionId: parentId, mode: child.mode } });
          }
        }
        moved = links;
        if (!links.size) return state;
        const former = new Set();
        let rows = byId, catalogs = projections;
        for (const [id, { parents, address }] of links) {
          for (const parent of parents) former.add(parent);
          if (rows[id].parentId !== address.parentSessionId) {
            if (rows === byId) rows = { ...byId };
            rows[id] = { ...rows[id], parentId: address.parentSessionId };
          }
          // 正打开的子会话还保留旧地址；让宿主按新地址重绑同一实例，不另开会话。
          const retained = manager?.addresses?.get(id);
          if (resolve && retained && parents.includes(retained.parentSessionId)) resolve.call(manager, address);
        }
        // 嵌套面包屑的同级切换器会先取第一个包含该子项的目录，再查摘要。
        for (const parent of former) {
          const snapshot = projections[parent], entries = snapshot?.values.subagentCatalog;
          if (!entries?.length) continue;
          const keep = entries.filter(child => {
            const link = links.get(child.id);
            return !link || child.createdAt !== link.createdAt || !link.parents.includes(parent);
          });
          if (keep.length === entries.length) continue;
          if (catalogs === projections) catalogs = { ...projections };
          let values = filtered.get(snapshot.values);
          if (values?.subagentCatalog.length !== keep.length || keep.some((entry, i) => entry !== values.subagentCatalog[i])) {
            values = { ...snapshot.values, subagentCatalog: keep };
            filtered.set(snapshot.values, values);
          }
          catalogs[parent] = { ...snapshot, values };
          if (rows[parent]?.projectionValues === snapshot.values) {
            if (rows === byId) rows = { ...byId };
            rows[parent] = { ...rows[parent], projectionValues: values };
          }
        }
        return rows === byId && catalogs === projections ? state : { ...state, byId: rows, projectionsBySession: catalogs };
      }

      // 从孙会话点直系父时宿主传的是子 ID，resolveTarget 默认先查缓存的旧目录。
      // 只修正这个子自身的地址；按 ID 单独打开原主或未移植成员仍走原路。
      function resolveTarget(target) {
        const byId = typeof target === 'string';
        const link = moved.get(byId ? target : target.childSessionId);
        return resolve.call(this, link && (byId || link.parents.includes(target.parentSessionId)) ? link.address : target);
      }
      const publish = state => set.call(list, project(state));
      if (resolve) manager.resolveTarget = resolveTarget;
      list.set = publish;
      const initial = list.getSnapshot(), next = project(initial);
      if (next !== initial) set.call(list, next);
      return () => {
        if (list.set === publish) list.set = set;
        if (manager?.resolveTarget === resolveTarget) {
          if (ownResolver) manager.resolveTarget = resolve;
          else delete manager.resolveTarget;
        }
      };
    }

    // 只订阅宿主已有列表。冷会话按需补读投影，不 retain、不打开历史，也不走交接 status。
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
          const response = await postJSON('api/auto-handoff', { action: 'sidebarShortfalls', ids }, controller.signal);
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
        postJSON('api/auto-handoff', { action: 'sidebarModels', provider }, controller.signal).then(async response => {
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
      const layer = botElement('span', 'mon-row-light');
      if (child) layer.dataset.child = '';
      layer.setAttribute('aria-hidden', 'true');
      const flare = botElement('span', 'mon-row-flare'), bits = botElement('span', 'mon-row-bits');
      flare.append(botElement('span', 'mon-row-track'));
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
      const tip = botElement('div', 'mon-row-reasons');
      tip.id = 'mon-row-reasons';
      tip.tabIndex = -1;
      tip.setAttribute('role', 'tooltip');
      const head = botElement('div', 'mon-reason-head');
      head.append(botElement('b', '', `未达标 · ${entries.length}`), botElement('span', '', '自身进度 / 合格线'));
      tip.append(head);
      function measure(n, limit, unit) {
        const value = botElement('span', '', `${n}/${limit} ${unit}`);
        value.toggleAttribute('data-short', n < limit);
        value.append(botElement('em', '', n < limit ? `差 ${limit - n} ${unit}` : '达标'));
        return value;
      }
      for (const { id, label, steps, turns } of entries) {
        const entry = botElement('div', 'mon-row-reason'), name = botElement('div', 'mon-reason-name');
        const title = id === sessionId ? '主会话' : (typeof label === 'string' && label.trim()) || '子代理';
        name.append(botElement('bdi', '', title));
        if (id !== sessionId) name.append(botElement('span', '', '#' + id.slice(-digits)));
        const stats = botElement('div', 'mon-reason-stats');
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
          const response = await postJSON('api/auto-handoff', { action: 'sidebarReasons', sessionId: id }, signal);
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

    const listRoots = '[data-sidebar-list-area],[role=tree],[data-session-panel-activities="subagents"],.mb-channels';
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

    function Trash() {
      return h('svg', { width: 16, height: 16, viewBox: '0 0 24 24', fill: 'none', stroke: 'currentColor',
        strokeWidth: 1.7, strokeLinecap: 'round', strokeLinejoin: 'round', 'aria-hidden': true },
      h('path', { d: 'M3 6h18M9 6V4a1 1 0 0 1 1-1h4a1 1 0 0 1 1 1v2M5 6l1 13q.2 2 2 2h8q1.8 0 2-2l1-13M10 10.5v6m4-6v6' }));
    }

    function DeleteRow({ sessionId, displayTitle, deletion, modules }) {
      const enabled = React.useSyncExternalStore(modules.subscribe, () => modules.enabled('manualDelete'));
      return h(React.Fragment, null, h('template', { 'data-mon-session': sessionId }), enabled && h('button', {
        type: 'button', className: 'dsh-ah-trash', title: '删除会话', 'aria-label': '删除会话',
        'aria-haspopup': 'dialog', 'aria-description': displayTitle || sessionId,
        onClick(event) {
          event.stopPropagation();
          event.preventDefault();
          void deletion.open(sessionId, displayTitle);
        },
      }, h(Trash)));
    }

    function DeleteMenu({ sessionId, displayTitle, useMenuOpenState, deletion, modules }) {
      const [, setOpen] = useMenuOpenState();
      if (!React.useSyncExternalStore(modules.subscribe, () => modules.enabled('manualDelete'))) return null;
      return h('button', {
        type: 'button', role: 'menuitem', className: 'dsh-ah-trash dsh-ah-menu',
        'aria-haspopup': 'dialog', 'aria-description': displayTitle || sessionId,
        onClick(event) {
          event.stopPropagation();
          setOpen(false);
          void deletion.open(sessionId, displayTitle);
        },
      }, h(Trash), '删除会话');
    }

    const deleteStyle = `
      .dsh-ah-trash, .dsh-ah-confirm, .dsh-ah-delete-error {
        --ah-ink:var(--dsw-alias-label-primary,CanvasText);
        --ah-paper:var(--dsw-alias-bg-base,Canvas);
        --ah-muted:color-mix(in srgb,var(--ah-ink) 72%,var(--ah-paper));
        --ah-alert:color-mix(in srgb,var(--dsw-alias-state-error-primary,#e53b50) 68%,var(--ah-ink));
        --ah-tint:color-mix(in srgb,var(--ah-alert) 10%,transparent);
      }
      .dsh-ah-trash { box-sizing:border-box; display:inline-flex; align-items:center; justify-content:center;
        margin:0; border:0; background:transparent; font:inherit; color:inherit; cursor:pointer; }
      .dsh-ah-trash { flex:none; width:24px; height:24px; margin-inline:-3px; border-radius:6px; padding:0; color:var(--ah-muted); }
      .dsh-ah-trash svg { flex:none; }
      .dsh-ah-trash.dsh-ah-menu { width:100%; height:auto; min-height:32px; margin:0; padding:6px 10px; gap:8px;
        justify-content:flex-start; color:var(--ah-alert); font-size:14px; font-weight:400; line-height:20px; }
      .dsh-ah-trash.dsh-ah-menu.mon-ask { --ah-alert:var(--ah-ink); --ah-tint:color-mix(in srgb,var(--ah-ink) 7%,transparent); }
      .mb-app .mb-source { padding:8px 12px; border-radius:12px; border:1px solid var(--mb-line); background:var(--mb-tint); font-size:13px; }
      .mb-app .mb-source strong { flex-basis:140px; }
      .mb-app .mb-source button { font-size:12px; padding:3px 9px; }
      .dsh-ah-trash:is(:hover,:focus-visible) { background:var(--ah-tint); color:var(--ah-alert); }
      .dsh-ah-trash:focus-visible { outline:2px solid var(--dsw-alias-brand-primary,currentColor); outline-offset:2px; }
      .dsh-ah-delete-error { position:fixed; z-index:2147483647; bottom:24px; left:50%; transform:translateX(-50%);
        box-sizing:border-box; width:max-content; max-width:min(480px,90vw); padding:10px 16px; border-radius:10px;
        background:var(--ah-paper); border:1px solid var(--ah-tint); color:var(--ah-alert); box-shadow:0 3px 15px #0002;
        font:14px/1.5 system-ui; overflow-wrap:anywhere; pointer-events:none; }
      .dsh-ah-confirm { box-sizing:border-box; width:min(432px,calc(100vw - 24px)); max-width:none; max-height:calc(100dvh - 24px);
        margin:auto; padding:clamp(16px,5vw,24px); pointer-events:auto; overflow:auto; overscroll-behavior:contain;
        background:var(--ah-paper); color:var(--ah-ink); border:1px solid color-mix(in srgb,var(--ah-ink) 10%,transparent);
        border-radius:18px; box-shadow:0 16px 48px #0e16282b,0 4px 12px #0e16280d;
        font-family:inherit; font-size:14px; line-height:22px; font-weight:400; text-align:start; white-space:normal; overflow-wrap:anywhere; }
      .dsh-ah-confirm[open] { display:flex; flex-direction:column; gap:16px; }
      .dsh-ah-confirm::backdrop { background:rgb(13 19 32 / 36%); }
      .dsh-ah-confirm :is(h2,p,footer) { margin:0; padding:0; }
      .dsh-ah-confirm h2 { display:flex; align-items:center; gap:10px; font:inherit; font-size:18px; line-height:26px; font-weight:600; }
      .dsh-ah-confirm h2 svg { flex:none; width:20px; height:20px; box-sizing:content-box; padding:7px; border-radius:11px;
        background:var(--ah-tint); color:var(--ah-alert); }
      .dsh-ah-delete-body { overflow:auto; overscroll-behavior:contain; scrollbar-width:thin; }
      .dsh-ah-delete-target { padding:12px 14px; margin-bottom:14px; border-radius:10px;
        background:color-mix(in srgb,var(--ah-ink) 5%,transparent); user-select:text; }
      .dsh-ah-delete-name { display:block; max-height:66px; overflow:auto; scrollbar-width:thin; font-size:15px; line-height:22px; font-weight:500; }
      .dsh-ah-delete-id { display:flex; align-items:baseline; gap:8px; margin-top:4px; font-size:12px; line-height:18px; color:var(--ah-muted); }
      .dsh-ah-delete-id code { min-width:0; padding:0; background:none; color:inherit; white-space:normal; user-select:all;
        font:400 12px/18px ui-monospace,Consolas,monospace; }
      .dsh-ah-confirm strong { color:var(--ah-alert); font-weight:600; }
      .dsh-ah-confirm .dsh-ah-delete-detail { margin-top:4px; color:var(--ah-muted); font-size:13px; line-height:20px; }
      .dsh-ah-confirm footer { display:flex; flex-wrap:wrap; justify-content:flex-end; gap:10px; margin-top:4px; }
      .dsh-ah-confirm button { min-height:36px; min-width:76px; padding:6px 16px; border-radius:9px;
        background:transparent; color:inherit; cursor:pointer; font:inherit; font-weight:500;
        border:1px solid var(--dsw-alias-border-l3,color-mix(in srgb,var(--ah-ink) 20%,transparent)); }
      .dsh-ah-confirm button:hover { background:var(--dsw-alias-interactive-bg-hover,color-mix(in srgb,var(--ah-ink) 7%,transparent)); }
      .dsh-ah-confirm button.dsh-ah-danger { min-width:100px; padding-inline:12px; border-color:transparent; background:#c83243; color:#fff; }
      .dsh-ah-confirm button.dsh-ah-danger:hover { background:#b32939; }
      .dsh-ah-confirm :focus-visible { outline:2px solid var(--dsw-alias-brand-primary,var(--ah-ink)); outline-offset:2px; }
      @media (max-height:360px) {
        .dsh-ah-confirm[open] { padding:14px; gap:10px; }
        .dsh-ah-confirm footer { margin-top:0; }
      }
    `;

    function DeleteNotice({ deletion, startRows, modules }) {
      React.useLayoutEffect(startRows, [startRows]);
      React.useEffect(() => deletion.reset, [deletion]);
      const { target, notice } = React.useSyncExternalStore(deletion.subscribe, deletion.getSnapshot) || {};
      const dialog = React.useRef(null), cancel = React.useRef(null);
      React.useLayoutEffect(() => {
        if (!target) return;
        const node = dialog.current, opener = document.activeElement;
        node.showModal();
        cancel.current.focus();
        return () => {
          node.close();
          if (opener?.isConnected && document.activeElement === document.body) opener.focus({ preventScroll: true });
        };
      }, [target]);
      return h(React.Fragment, null, h('style', null, windowStyle + rowStyle + deleteStyle),
        modules && h(FirstSetup, { store: modules, path: '「设置 → 老Mon 模块 → 自动模式」', load: loadSummaryOptions, finish: modules.finishSetup }),
        target && h('dialog', {
          ref: dialog, className: 'dsh-ah-confirm', 'aria-labelledby': 'dsh-ah-delete-title', 'aria-modal': true,
          'aria-describedby': 'dsh-ah-delete-info dsh-ah-delete-target',
          onKeyDown(event) {
            if (event.key !== 'Escape' || event.isComposing) return;
            event.preventDefault(); event.stopPropagation(); deletion.cancel();
          },
          onCancel(event) { event.preventDefault(); deletion.cancel(); },
        },
        h('h2', { id: 'dsh-ah-delete-title' }, h(Trash), '删除会话？'),
        h('div', { className: 'dsh-ah-delete-body' },
          h('div', { id: 'dsh-ah-delete-target', className: 'dsh-ah-delete-target' },
            h('bdi', { className: 'dsh-ah-delete-name' }, target.title),
            h('div', { className: 'dsh-ah-delete-id' }, 'ID', h('code', { dir: 'ltr' }, target.sessionId))),
          h('div', { id: 'dsh-ah-delete-info' },
            h('p', null, '将立即删除本地会话历史，', h('strong', null, '此操作不可撤销。')),
            h('p', { className: 'dsh-ah-delete-detail' }, '对应的会话助手、它的聊天和定时任务也会移除。会一并删除当前归属的子代理和多级后代历史，0.4 还包括关联侧聊。项目文件不受影响。'))),
        h('footer', null,
          h('button', { ref: cancel, type: 'button', onClick: deletion.cancel }, '取消'),
          h('button', { type: 'button', className: 'dsh-ah-danger', onClick: deletion.confirm }, '立即删除'))),
        notice && h('div', { className: 'dsh-ah-delete-error', role: 'alert' }, notice.title, '：', notice.error));
    }

    // 沿圆角矩形的真实周长采样，相位顺时针推进；首尾共用一个周期，四角也不断开。
    // 只在尺寸变化时重建波形，帧间插值由浏览器完成，不跑逐帧脚本。
    function mountChildWave(host) {
      const frame = botElement('div', 'mon-child-wave');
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

    // mon-drafts:start
    function installDrafts(ctx, React) {
      const { sessions, slots } = ctx;
      if (!sessions?.binding || !sessions.retain) return;
      const tracked = new Map(), h = React.createElement;
      // 只用原生会话 Store，不建一份会在清空或发送后重新回填的草稿副本。
      function stored(id) {
        try {
          const draft = JSON.parse(localStorage.getItem(`dsh.conversation.${id}`))?.draft;
          return typeof draft === 'string' ? { text: draft, references: [] } : draft;
        } catch { return undefined; }
      }
      function pending(shell, state) {
        return state.phase === 'sending' || state.phase === 'submitting' || state.phase === 'adjudicating' || !!shell.detachedDrafts?.size;
      }
      function track(binding, shell, actions) {
        const { sessionId: id, session } = binding;
        let held, last, views = 0;
        const record = { mount, stop, shell };
        tracked.set(binding, record);
        const offInput = shell.state.subscribe(sync);
        const offSession = session.subscribe(() => { if (session.getSnapshot().removed) stop(); });

        function release() {
          const previous = held;
          held = undefined;
          previous?.release();
        }
        function stop() {
          if (tracked.get(binding) !== record) return;
          tracked.delete(binding);
          offInput(); offSession(); release();
        }
        function sync() {
          if (tracked.get(binding) !== record) return;
          if (sessions.binding(id) !== binding || session.getSnapshot().removed) return stop();
          const state = shell.state.getSnapshot(), draft = shell.draftSnapshot;
          // 宿主的 writer 只在视图 useEffect 挂载期间有效。直接写同一 Store 的同一份
          // 语义快照，保留命令、引用、引用块；切走后的提交成功、失败还原也跟随原壳。
          if (draft && draft !== last) {
            last = draft;
            actions.setDraft(draft);
          }
          // 导航先释放 mainView，再清理 React 视图，不能等到 cleanup 才留住草稿。
          // 0.2 引用连历史一起保留；离开时核对文本已写回即可释放。附件只存在于输入壳。
          if (!pending(shell, state) && !state.attachmentIds?.length) {
            if (!state.draft && (!held || !stored(id)?.text)) return views ? release() : stop();
            if (!views && draft && JSON.stringify(stored(id)) === JSON.stringify(draft)) return stop();
          }
          if (!held) {
            const target = sessions.subagentAddress?.(id) ?? id;
            held = sessions.retain(target, { source: 'monDraft', connection: false });
          }
        }
        function mount() {
          views++;
          sync();
          return () => { views--; sync(); };
        }
        return record;
      }

      // 桌面“新建”会分配新的 ID，旧空白行随即被侧栏和搜索隐藏。只导航回原会话，
      // 不把它的正文、引用或附件复制进新会话。多个空白草稿按预览分别选择。
      function preview(id) {
        const shell = tracked.get(sessions.binding(id))?.shell;
        const state = shell?.state.getSnapshot();
        if (state && pending(shell, state)) return '';
        const text = state ? state.draft : stored(id)?.text;
        if (typeof text === 'string' && text.trim()) return text.trim().replace(/\s+/gu, ' ');
        return state?.attachmentIds?.length ? `${state.attachmentIds.length} 个附件` : '';
      }
      function BlankDrafts({ sessionId, useSessions, useWorkspaces }) {
        const byId = useSessions(s => s.byId), workspaces = useWorkspaces(s => s);
        const rows = React.useMemo(() => {
          const workspace = workspaces.items.find(w => w.sessionIds.includes(sessionId));
          if (!workspace || !byId[sessionId]?.retainedBy?.mainView) return [];
          const result = [];
          for (const id of workspace.sessionIds) {
            const row = byId[id];
            if (id === sessionId || !row?.blank || row.running || row.origin === 'subagent' || row.origin === 'side' || workspaces.archivedSessionIds.includes(id)) continue;
            const text = preview(id);
            if (text) result.push({ id, text });
          }
          return result;
        }, [sessionId, byId, workspaces]);
        if (!rows.length) return null;
        const label = '返回未发送草稿';
        const buttons = rows.map(({ id, text }) => h('button', {
          key: id, type: 'button', title: text.slice(0, 160), onClick: () => ctx.uiWorkspace.openSession(id),
        }, rows.length === 1 ? label + ' · ' : '', text.slice(0, 80)));
        return h('div', { className: 'mon-draft-links' }, h('style', null, `
          .mon-draft-links { color:var(--dsw-alias-label-secondary, inherit); font:13px/1.6 system-ui; margin:0 0 6px; min-width:0; }
          .mon-draft-links :is(summary,button) { cursor:pointer; padding:3px 9px; border:0; background:none; color:inherit; border-radius:8px; font:inherit; }
          .mon-draft-links button { display:block; text-align:start; white-space:nowrap; overflow:hidden; text-overflow:ellipsis; max-width:100%; }
          .mon-draft-links :is(summary,button):hover { background:var(--dsw-alias-interactive-bg-hover,#8882); }
          .mon-draft-links details { max-height:130px; overflow:auto; }
        `), rows.length === 1 ? buttons[0] : h('details', { key: sessionId }, h('summary', null, `${label} (${rows.length})`), ...buttons));
      }
      function DraftBinding({ sessionId, session, actions, inputActions, useSessions, useWorkspaces }) {
        React.useLayoutEffect(() => {
          if (!sessionId || !inputActions) return;
          const binding = sessions.binding(sessionId);
          const service = binding?.ctx.get('conversation');
          if (!service?.input?.for) return;
          const shell = service.input.for(binding.ctx);
          if (shell.actions !== inputActions) return;
          return (tracked.get(binding) ?? track(binding, shell, actions)).mount();
        }, [sessionId, actions, inputActions]);
        return session?.blank && !session.removed && !session.subagent && useSessions && useWorkspaces
          ? h(BlankDrafts, { sessionId, useSessions, useWorkspaces }) : null;
      }

      // conversation.view 声明时 conversation.session 的 Store 已注册；这时 input.dock
      // 也已声明，同时覆盖空白新会话、普通会话和侧开对话。无工作区时没有输入壳。
      slots.inject('conversation.view', () => {
        const store = slots.entries('conversation.session').find(e => e.store?.spec?.persist === 'dsh.conversation')?.store;
        if (store) return slots.register({ name: 'conversation.input.dock', id: 'mon-drafts', store }, DraftBinding);
      });
      ctx.effect(() => () => { for (const record of tracked.values()) record.stop(); });
    }
    // mon-drafts:end

    // 聊天搜索只在按快捷键时建立面板。命中位置来自宿主会话日志，不按气泡文字猜测是哪一条。
    const searchStyle = `
      .mon-search { --edge:var(--dsw-alias-border-l3,#89989e42); --accent:var(--dsw-alias-brand-primary,#148562);
        position:fixed; inset:min(10vh,76px) 0 auto; margin:0 auto; z-index:2147483647; color:var(--dsw-alias-label-primary,CanvasText);
        background:var(--dsw-alias-bg-base,Canvas); border:1px solid var(--edge); border-radius:16px; padding:8px;
        width:min(540px,calc(100vw - 20px)); max-height:82vh; font:14px/1.5 system-ui,sans-serif; box-sizing:border-box;
        box-shadow:0 12px 52px #0e23352b,0 2px 9px #0e233514; display:flex; flex-direction:column; -webkit-app-region:no-drag; }
      .mon-search button,.mon-search input { font:inherit; color:inherit; border:0; background:none; border-radius:8px; padding:5px 10px; }
      .mon-search button { cursor:pointer; text-align:left; }
      .mon-search button:hover,.mon-search button:focus-visible,.mon-search .mon-hit[aria-current] { background:color-mix(in srgb,currentColor 6%,transparent); }
      .mon-search .mon-query,.mon-search .mon-scope { display:flex; align-items:center; gap:4px; padding:2px 4px; }
      .mon-search .mon-query { border-bottom:1px solid var(--edge); margin-bottom:5px; padding-bottom:6px; }
      .mon-search input { flex:1; font-size:16px; min-width:0; outline:none; }
      .mon-search .mon-query button { font-size:20px; line-height:22px; }
      .mon-search .mon-scope { flex-wrap:wrap; font-size:13px; }
      .mon-search [aria-pressed=true] { background:color-mix(in srgb,var(--accent) 12%,transparent); color:var(--accent); font-weight:600; }
      .mon-search [role=status],.mon-search small { color:var(--dsw-alias-label-secondary,inherit); font-size:12px; }
      .mon-search [role=status] { margin-inline: auto 6px; overflow-wrap:anywhere; }
      .mon-search .mon-hits { overflow-y:auto; overscroll-behavior:contain; scrollbar-width:thin; }
      .mon-search .mon-hit,.mon-search .mon-more { display:block; padding:9px 12px; width:100%; box-sizing:border-box; margin-top:3px; }
      .mon-hit small { display:block; text-overflow:ellipsis; overflow:hidden; white-space:nowrap; margin-bottom:3px; }
      .mon-hit time { float:right; margin-left:10px; font-variant-numeric:tabular-nums; }
      .mon-hit span { display:-webkit-box; -webkit-line-clamp:3; -webkit-box-orient:vertical; overflow:hidden; overflow-wrap:anywhere; }
      .mon-hit[aria-current] { box-shadow:inset 3px 0 var(--accent); }
      .mon-search .mon-more { text-align:center; color:var(--accent); }
      .mon-search mark { background:#ffdc74; color:#372908; border-radius:3px; }
      .mon-match { outline:2px solid #e3a51b; outline-offset:3px; border-radius:8px; background-color:#ffca3021; }
      ::highlight(mon-history) { background-color:#ffda56; color:#261c00; }
    `;
    const conversationSelector = '[data-conversation-session]';
    const inSidebar = node => node.closest('[data-conversation-variant="embedded"],[data-sidebar-chat],[data-rightbar-col],[data-sidebar-right-panel]');
    const onScreen = node => node?.isConnected && node.getClientRects().length && !node.closest('[inert],[aria-hidden=true]');
    const nextPaint = () => new Promise(requestAnimationFrame);
    function messageKey(chat, hit) {
      if (!chat) return;
      const matches = node => hit.role === 'assistant'
        ? node?.kind === 'assistant-step' && node.data.finalNode?.seq === hit.seq
        : node?.data?.seq === hit.seq && ['user', 'steering', 'context', 'turn-trigger'].includes(node.kind);
      const keys = hit.turn != null && chat.locations?.getTurn(hit.turn);
      if (keys) for (const key of keys) if (matches(chat.nodes.get(key))) return key;
      for (const node of chat.nodes.values()) if (matches(node)) return node.key;
    }
    async function locateHistory(ctx, origin, hit, signal) {
      const id = hit.sessionId, ui = ctx.uiWorkspace, sessions = ctx.sessions;
      const same = origin?.dataset.conversationSession === id && onScreen(origin);
      const target = sessions.subagentAddress?.(id) ?? (hit.parentId
        ? { parentSessionId: hit.parentId, childSessionId: id, mode: hit.mode || 'unknown' } : id);
      if (!same) await ui.openSession(target);
      signal.throwIfAborted();
      const reference = ui.mainReference;
      const binding = reference?.sessionId === id && reference.ready ? await reference.ready : sessions.binding(id);
      signal.throwIfAborted();
      if (!binding) throw new Error('无法打开该会话');
      const view = ctx.uiConversation.binding(binding);
      view.activate('chat');
      const source = view.target('chat');
      let key = messageKey(source.getSnapshot(), hit);
      if (!key) {
        // 原生 loadThrough 在普通上翻尚未完成时会直接返回。先接收已经在路上的一页。
        const session = binding.session;
        for (;;) {
          const state = session.getSnapshot?.();
          if (state?.openState === 'error') throw new Error('无法打开该会话');
          if (!state?.loadingOlder && state?.openState !== 'loading') {
            if (state?.historyLoadStatus === 'pendingConsumption') session.consumeOlder();
            break;
          }
          await nextPaint();
          signal.throwIfAborted();
        }
        await session.loadThrough(Math.min(hit.turnSeq ?? hit.seq, hit.seq));
        signal.throwIfAborted();
        key = messageKey(source.getSnapshot(), hit);
        if (!key && view.snapshot?.getSnapshot()?.inheritedHistoryFolded) view.setInheritedHistoryFolded?.(false);
      }
      // 等待会话切换和历史窗口提交。助手的 reasoning/response 共用一个 key，定位正文而非思考行。
      const selector = `[data-conversation-session="${CSS.escape(id)}"]`;
      const until = performance.now() + 5000;
      let revealed, tab, shownAt, snapshot;
      while (performance.now() < until) {
        await nextPaint();
        signal.throwIfAborted();
        const root = same && onScreen(origin) && origin.matches(selector) ? origin :
          Array.from(document.querySelectorAll(selector)).find(node => onScreen(node) && !inSidebar(node));
        if (!root) continue;
        if (!inSidebar(root)) {
          const first = root.parentElement.querySelector('[data-conversation-tabs] [role=tab]');
          if (first && first !== tab && first.getAttribute('aria-selected') === 'false') { tab = first; first.click(); continue; }
        }
        if (!key && snapshot !== source.getSnapshot()) { snapshot = source.getSnapshot(); key = messageKey(snapshot, hit); }
        if (!key) continue;
        const row = root.querySelector(`[data-chat-node-key="${CSS.escape(key)}"]:not([data-chat-group-part="reasoning"])`);
        if (!row) continue;
        if (revealed !== row || (row.closest('[hidden="until-found"]') && performance.now() - shownAt > 200)) {
          revealed = row; shownAt = performance.now();
          row.dispatchEvent(new Event('beforematch', { bubbles:true }));
          if (hit.relay) row.querySelector('button[aria-expanded=false],[role=button][aria-expanded=false]')?.click();
          continue;
        }
        if (!row.closest('[hidden]') && row.offsetHeight && performance.now() - shownAt > 180) return row;
      }
      throw new Error('未能定位这条消息，请重新搜索');
    }
    // 用跨文本节点的 Range 标记 Markdown 正文，不向 React 管理的消息插入标签。
    function revealHistory(row, query, pattern) {
      row.classList.add('mon-match');
      row.scrollIntoView({ block:'center', inline:'nearest', behavior:'instant' });
      const walk = document.createTreeWalker(row, NodeFilter.SHOW_TEXT), nodes = [];
      let text = '';
      for (let node; node = walk.nextNode();) {
        if (node.parentElement.closest('style,script,button,[hidden],[aria-hidden=true]')) continue;
        nodes.push([node, text.length]); text += node.data;
      }
      const index = text.search(pattern);
      if (index >= 0) {
        const range = document.createRange(), end = index + query.length;
        for (const [node, offset] of nodes) {
          if (index >= offset && index < offset + node.length) range.setStart(node, index - offset);
          if (end <= offset + node.length) { range.setEnd(node, end - offset); break; }
        }
        if (CSS.highlights) CSS.highlights.set('mon-history', new Highlight(range));
        // 长回复可能跨过多屏，优先把命中的那一行放到可读区。
        for (let box = range.startContainer.parentElement; box; box = box.parentElement) {
          if (box.scrollHeight > box.clientHeight && /auto|scroll/.test(getComputedStyle(box).overflowY)) {
            const rect = range.getBoundingClientRect();
            if (rect.height) box.scrollTop += rect.top - box.getBoundingClientRect().top - box.clientHeight * .36;
          }
          if (box.hasAttribute('data-conversation-scroll')) break;
        }
      }
      return () => { row.classList.remove('mon-match'); CSS.highlights?.delete('mon-history'); };
    }
    function installHistorySearch(ctx) {
      if (!window.addEventListener || !ctx.uiWorkspace) return () => {};
      let panel, input, status, list, origin, pointer, previous, style, pending, debounce, removeMark, fade;
      let scope = 'current', query = '', pattern, sessionId, cursor, active;
      function cancel() { clearTimeout(debounce); pending?.abort(); pending = undefined; }
      function unmark() { clearTimeout(fade); removeMark?.(); removeMark = undefined; }
      function close(restore) {
        cancel(); panel?.remove();
        panel = input = status = list = active = origin = undefined;
        if (restore && previous?.isConnected) previous.focus({ preventScroll:true });
        previous = undefined;
      }
      function select(button) {
        active?.removeAttribute('aria-current'); active = button;
        active?.setAttribute('aria-current', 'true');
      }
      async function jump(hit) {
        cancel(); unmark();
        const { signal } = pending = new AbortController();
        status.textContent = '正在定位…';
        try {
          const row = await locateHistory(ctx, origin, hit, signal);
          signal.throwIfAborted();
          close(false);
          removeMark = revealHistory(row, query, pattern);
          fade = setTimeout(unmark, 5000);
        } catch (error) {
          if (!signal.aborted) status.textContent = error.message;
        }
      }
      function result(hit) {
        const button = botElement('button', 'mon-hit');
        const who = hit.relay ? '任务' : hit.role === 'user' ? '用户' : '助手';
        const title = (hit.parentId ? '子代理 · ' : '') + (hit.title || hit.sessionId);
        const meta = botElement('small', '', who + '  ·  ' + title), preview = botElement('span', '');
        if (Number.isFinite(hit.time)) meta.prepend(botElement('time', '', dateLabel(hit.time)));
        const at = hit.text.search(pattern);
        if (at < 0) preview.textContent = hit.text;
        else preview.append(hit.text.slice(0, at), botElement('mark', '', hit.text.slice(at, at + query.length)), hit.text.slice(at + query.length));
        button.append(meta, preview); button.title = title;
        button.onfocus = () => select(button);
        button.onclick = () => { select(button); void jump(hit); };
        return button;
      }
      async function search() {
        cancel();
        const { signal } = pending = new AbortController();
        list.querySelector('.mon-more')?.remove();
        status.textContent = '搜索中…';
        try {
          let data;
          do {
            const response = await postJSON('api/auto-handoff', { action:'searchHistory', query, scope, sessionId, cursor }, signal);
            data = await response.json();
            signal.throwIfAborted();
            if (!response.ok || !data.ok || !Array.isArray(data.hits)) throw new Error(data.error || '搜索失败，请重试');
            cursor = data.next;
          } while (cursor && !data.hits.length);
          list.append(...data.hits.map(result));
          const count = list.childElementCount;
          status.textContent = count ? `${count}${cursor ? '+' : ''} 条结果` : '没有匹配的消息';
          if (!active) select(list.firstElementChild);
          else if (data.hits.length) { select(list.children[count - data.hits.length]); active.scrollIntoView({ block:'nearest' }); }
          if (cursor) {
            const more = botElement('button', 'mon-more', '加载更多');
            more.onclick = search; list.append(more);
          }
        } catch (error) {
          if (!signal.aborted) status.textContent = error.message;
        } finally { if (pending?.signal === signal) pending = undefined; }
      }
      function refresh(immediate) {
        cancel(); cursor = active = undefined; list.replaceChildren();
        query = input.value.trim();
        pattern = new RegExp(query.replace(/[.*+?^${}()|[\]\\]/g, '\\$&'), 'iu');
        for (const button of panel.querySelectorAll('[data-scope]')) button.setAttribute('aria-pressed', String(button.dataset.scope === scope));
        if (!query) status.textContent = scope === 'current' ? '输入关键词搜索此对话' : '搜索所有会话和子代理';
        else if (!sessionId && scope === 'current') status.textContent = '请先打开对话，或选择全局';
        else {
          status.textContent = '搜索中…';
          if (immediate) void search();
          else debounce = setTimeout(search, 200);
        }
      }
      function open(target) {
        if (panel) { input.focus(); input.select(); return; }
        unmark(); previous = document.activeElement;
        const current = target?.closest?.(conversationSelector), last = pointer?.deref();
        origin = onScreen(current) ? current : onScreen(last) ? last : undefined;
        const ui = ctx.uiWorkspace;
        sessionId = origin?.dataset.conversationSession ?? ui.mainReference?.sessionId ?? ui.selection?.getSnapshot()?.sessionId;
        if (!sessionId) {
          const rows = ctx.sessions.list?.getSnapshot()?.byId ?? {};
          sessionId = Object.keys(rows).find(id => rows[id]?.retainedBy?.mainView);
        }
        if (!origin && sessionId) origin = Array.from(document.querySelectorAll(conversationSelector)).find(node =>
          node.dataset.conversationSession === sessionId && onScreen(node) && !inSidebar(node));
        if (!sessionId) scope = 'global';
        if (!style) { style = botElement('style', '', searchStyle); document.head.append(style); }
        panel = botElement('section', 'mon-search'); panel.setAttribute('role', 'search'); panel.setAttribute('aria-label', '聊天记录');
        const line = botElement('div', 'mon-query'), tabs = botElement('div', 'mon-scope'), exit = botElement('button', '', '×');
        input = botElement('input', ''); input.placeholder = '搜索聊天记录'; input.setAttribute('aria-label', input.placeholder);
        input.value = query; input.autocomplete = 'off'; input.spellcheck = false;
        input.oncompositionstart = () => { cancel(); active = undefined; list.replaceChildren(); status.textContent = ''; };
        input.oninput = e => { if (!e.isComposing) refresh(false); };
        input.oncompositionend = () => refresh(false);
        exit.setAttribute('aria-label', '关闭搜索'); exit.title = '关闭搜索 (Esc)'; exit.onclick = () => close(true);
        line.append(input, exit);
        for (const [id, title] of [['current', '当前对话'], ['global', '全局']]) {
          const button = botElement('button', '', title); button.dataset.scope = id;
          button.onclick = () => { scope = id; refresh(true); input.focus(); };
          tabs.append(button);
        }
        status = botElement('span', ''); status.setAttribute('role', 'status'); tabs.append(status);
        list = botElement('div', 'mon-hits'); panel.append(line, tabs, list); document.body.append(panel);
        input.focus(); input.select(); refresh(true);
      }
      function keydown(event) {
        if (event.isComposing) return;
        const key = event.key;
        if ((event.ctrlKey || event.metaKey) && !event.shiftKey && !event.altKey && (key === 'f' || key === 'F')) {
          event.preventDefault(); event.stopImmediatePropagation(); open(event.target); return;
        }
        if (!panel) return;
        if (key === 'Escape') { event.preventDefault(); event.stopImmediatePropagation(); close(true); return; }
        if (event.target !== input) return;
        if (key === 'Enter') {
          event.preventDefault();
          if (active) active.click(); else if (!pending) refresh(true);
        } else if (active && (key === 'ArrowDown' || key === 'ArrowUp')) {
          event.preventDefault();
          const next = key === 'ArrowDown' ? active.nextElementSibling : active.previousElementSibling;
          if (next?.classList.contains('mon-more')) next.click();
          else if (next) { select(next); next.scrollIntoView({ block:'nearest' }); }
        }
      }
      function press(event) {
        if (panel?.contains(event.target)) return;
        const chat = event.target.closest?.(conversationSelector);
        pointer = chat && new WeakRef(chat);
        if (panel) close(false);
      }
      const detach = onEvents([window, ['keydown'], keydown, true], [window, ['pointerdown'], press, true]);
      return () => { detach(); close(false); unmark(); style?.remove(); };
    }

    function installResumeLines(ctx) {
      const kind = 'mon-resume-line';
      const batches = new Map();
      // 同一批历史行只查一次。不能按当前页的可见节点计数，否则上翻时段号会变化。
      function order(sessionId) {
        if (!batches.has(sessionId)) {
          const query = Promise.resolve().then(async () => {
            batches.delete(sessionId);
            const response = await postJSON('api/auto-handoff', { action: 'resumeLines', sessionId });
            if (!response.ok) return;
            const result = await response.json();
            if (result.sessionId === sessionId) return new Map(result.ids.map((id, i) => [id, i + 1]));
          });
          batches.set(sessionId, query);
        }
        return batches.get(sessionId);
      }
      function ResumeLine({ sessionId, node: { id } }) {
        const [row, setRow] = React.useState(null);
        React.useEffect(() => {
          let live = true;
          order(sessionId).then(ids => {
            const n = ids?.get(id);
            if (live && n) setRow({ sessionId, id, n });
          }).catch(() => { /* 离线时不猜测页外段号。 */ });
          return () => { live = false; };
        }, [sessionId, id]);
        if (!row || row.sessionId !== sessionId || row.id !== id) return null;
        const { n } = row, title = `自动续接：第 ${n} 段 → 第 ${n + 1} 段`;
        return h('div', { className: 'mon-resume-line', role: 'separator', title, 'aria-label': title, dir: 'ltr' },
          h('span', null, `${n}→${n + 1}`));
      }
      // 非独占节点：保留宿主原有的摘要按钮，分界行不随工具过程折叠。
      ctx.uiConversation.events.register({
        kind, target: 'chat',
        match(event) {
          if (event.type !== 'user/message' || event.surfaceOp?.op !== 'replace') return null;
          const { source, content } = event.data;
          return source?.kind === 'compact-checkpoint' && source.sourceCommandId === undefined && source.compactionId &&
            content?.some(b => b.type === 'text' && b.text === '【自动续接 · 工作摘要】\n')
            ? { id: source.compactionId, role: 'start' } : null;
        },
        start: (_, match) => ({ seq: match.event.seq }),
        update: context => context.state,
        buildViewNode: c => c.start ? { key: c.key, kind, id: c.id, target: 'chat', anchorSeq: c.start.event.seq - .01,
          location: c.start.location, visibility: 'visible', groupTree: 'turn', data: c.state } : null,
      });
      const name = 'conversation.chat.node';
      ctx.slots.inject(name, () => ctx.slots.register({ name, key: kind }, ResumeLine));
    }

    return {
      inject: ['slots', 'sessions', 'layout', 'uiWorkspace', 'uiConversation'],
      apply(ctx) {
        const stopMotion = mountMotion();
        installDrafts(ctx, React);
        ctx.effect?.(() => installHistorySearch(ctx));
        if (ctx.uiConversation?.events) installResumeLines(ctx);
        const actions = 'conversation.session.header.actions';
        decorateSlot(ctx.slots, 'conversation.input.permission', undefined, 'permission.access', (Permission, props) =>
          h(React.Fragment, null, h(Permission, props), h(ContinueButton, { key: props.sessionId,
            sessionId: props.sessionId, locked: props.locked, sessions: ctx.sessions })));
        const modules = moduleStore(ctx), signals = sessionLights(ctx.sessions, modules);
        const catalogView = (Catalog, props) => catalogReading(Catalog, props, modules, signals);
        decorateSlot(ctx.slots, actions, 'subagent-catalog', 'subagent', catalogView);
        decorateSlot(ctx.slots, 'conversation.session.header.lineage', undefined, 'subagent', catalogView);
        decorateSlot(ctx.slots, 'sidebar.chat.conversation', undefined, undefined, sideChildReading);
        ctx.slots.inject(actions, () => ctx.slots.register({ name: actions, id: 'mon-child-frame' }, ChildWindow));
        decorateSlot(ctx.slots, dock, 'activity', 'chat', (Pill, props) => activityReading(Pill, props, modules, signals));
        ctx.slots.inject('settings.section', () => ctx.slots.register({
          name: 'settings.section', id: 'mon-modules', order: 545, label: '老Mon 模块', inject: () => ({ modules }),
        }, ModuleSettings));
        ctx.slots.inject('settings.section.icon', () => ctx.slots.register({
          name: 'settings.section.icon', id: 'mon-modules', order: 545, inject: () => ({}),
        }, ModulesIcon));
        const store = botStore(ctx, modules);
        const closeBot = installBotUI(ctx, modules, store);
        const deletion = deletionService(ctx, modules);
        const closeSessionMenus = installSessionMenus(ctx, modules, store, deletion);
        modules.subscribe(() => { if (deletion.getSnapshot()?.target && !modules.enabled('manualDelete')) deletion.cancel(); });
        ctx.effect?.(() => installTransferredParents(ctx.sessions));
        const hover = {};
        const hoverSlot = 'sidebar.session.row.hover';
        ctx.slots.inject(hoverSlot, () => ctx.slots.register({
          name: hoverSlot, id: 'mon-row-hover', inject: () => ({ hover }),
        }, HoverMarker));
        let stopRows;
        const startRows = () => {
          stopRows?.();
          const stop = stopRows = mountRowLights(signals, hover);
          return () => { if (stopRows === stop) { stop(); stopRows = undefined; } };
        };
        ctx.effect?.(() => () => {
          closeSessionMenus(); stopRows?.(); signals.close(); modules.close(); closeBot(); deletion.reset(); disposeGlow(); stopMotion();
        });
        for (const [name, id, order, component] of [
          ['sidebar.workspaces.session.row.action', 'row', 300, DeleteRow],
          ['sidebar.workspaces.session.menu.item', 'menu', 600, DeleteMenu],
          ['shell.overlay', 'notice', 500, DeleteNotice],
        ]) {
          ctx.slots.inject(name, () => ctx.slots.register({
            name, id: `dsh-auto-handoff.delete-${id}`, order, inject: () => ({ deletion, modules, startRows }),
          }, component));
        }
        let reload = takeReload();
        const watchHandoff = (sessionId, publish) => {
          // React 严格模式同一轮会先清理再挂载，下一轮开始不再允许恢复。
          queueMicrotask(() => { reload = undefined; });
          const prior = reload?.sessionId === sessionId ? reload : undefined;
          let view, stopProjection, tone;
          const render = value => {
            tone = value;
            publish(view.projectionOnly ? { ...view, earlySteps: tone === 'red' } : view);
          };
          const stop = observe(ctx, sessionId, next => {
            view = next;
            if (view.projectionOnly && !stopProjection) {
              stopProjection = signals.watch(sessionId, render);
              if (tone !== undefined) return;
            } else if (!view.projectionOnly && stopProjection) {
              stopProjection();
              stopProjection = tone = undefined;
            }
            render(tone);
          }, prior, modules, signals);
          return () => { stopProjection?.(); stop(); };
        };
        const binding = store => store && { subscribe: store.subscribe?.bind(store), getSnapshot: () => store.getSnapshot() };
        const catalog = binding(ctx.sessions?.list), panel = binding(ctx.layout?.panelInfo);
        ctx.slots.inject(dock, () => ctx.slots.register({
          name: dock, id: 'dsh-auto-handoff', order: 5,
          inject: () => ({ watchHandoff, catalog, panel }),
        }, Decoration));
      },
    };
  },
});
