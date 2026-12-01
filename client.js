window.__ModuleLoader__.load({
  id: 'dsh-plugin-notifications',
  factory(require) {
    const { createElement: h, useEffect, useRef } = require('react');
    const ns = 'dsh-notifications';
    const copy = {
      zh: { center: '通知中心', unread: '未读', read: '已读', close: '关闭', dismiss: '收起横幅（保留未读）', view: '查看通知', mark: '标为已读', all: '全部标为已读', empty: '还没有通知', loading: '正在读取通知…', retry: '重新连接', offline: '通知同步中断，正在重试。', failed: '操作失败，请重试。', older: '更早的通知', newer: '较新的通知', link: '打开链接（新标签页）' },
      en: { center: 'Notification center', unread: 'Unread', read: 'Read', close: 'Close', dismiss: 'Dismiss banner (keep unread)', view: 'View notifications', mark: 'Mark as read', all: 'Mark all as read', empty: 'No notifications yet', loading: 'Loading notifications…', retry: 'Reconnect', offline: 'Notification sync interrupted. Retrying.', failed: 'Action failed. Please try again.', older: 'Older notifications', newer: 'Newer notifications', link: 'Open link (new tab)' },
    };
    Object.assign(copy.zh,{clear:'清除已读',clearConfirm:'删除所有已读通知？此操作无法撤销。',cleared:'已清除已读通知。',nothing:'没有可清除的已读通知。',policy:'已读通知保留 {days} 天，最多保留 {max} 条，超出时自动清理最早的通知。'});
    Object.assign(copy.en,{clear:'Clear read',clearConfirm:'Delete all read notifications? This cannot be undone.',cleared:'Read notifications cleared.',nothing:'No read notifications to clear.',policy:'Read notifications are kept for {days} days, up to {max} in total; the oldest are removed automatically.'});
    Object.assign(copy.zh,{unknown:'未读数待同步',saved:'已标为已读。',savedAll:'已全部标为已读。',unchanged:'已是已读状态。',saving:'正在保存…',cache:'正在显示上次同步的通知。'});
    Object.assign(copy.en,{unknown:'Unread count unavailable',saved:'Marked as read.',savedAll:'All marked as read.',unchanged:'Already marked as read.',saving:'Saving…',cache:'Showing previously synced notifications.'});
    function safeLink(url) {
      if (typeof url !== 'string' || !/^https:\/\//i.test(url) || /[\s\\\u0000-\u001f\u007f]/u.test(url)) return null;
      try { const u = new URL(url); return u.protocol === 'https:' && !u.username && !u.password && u.hostname ? u.href : null; } catch { return null; }
    }
    // Atomically share only a high-water ID (no notification content) between
    // tabs on this origin. A single readwrite transaction serializes claimants.
    async function claim(win, inboxId, id) {
      if (typeof inboxId !== 'string' || !inboxId) return false;
      const db = await new Promise((resolve,reject) => {
        const open = win.indexedDB.open('dsh-notification-banners-v1',1);
        open.onupgradeneeded = () => open.result.createObjectStore('seen');
        open.onerror = () => reject(open.error); open.onsuccess = () => resolve(open.result);
      });
      try { return await new Promise((resolve,reject) => {
        const tx=db.transaction('seen','readwrite'), store=tx.objectStore('seen'), read=store.get(inboxId); let claimed=false;
        read.onsuccess=()=>{ if (!(read.result>=id)) { store.put(id,inboxId); claimed=true; } };
        tx.oncomplete=()=>resolve(claimed); tx.onabort=()=>reject(tx.error);
      }); } finally { db.close(); }
    }
    function inbox(rpc, win) {
      const listeners = new Set();
      const state = { getSnapshot: () => s, subscribe(fn) { listeners.add(fn); return () => listeners.delete(fn); } };
      let s = { open: false, count: null, total: null, retention: null, feedback: null, banner: null, rows: [], next: null, previous: false, status: 'loading', paging: false, marking: false, failed: false };
      let rev, home, bannerTimer, stack = [], target = [], watch, page, action, timer, backoff = 800, disposed = false;
      const publish = patch => { if (!disposed) { s = { ...s, ...patch }; for (const fn of listeners) fn(); } };
      async function call(method, args, signal) {
        const r = await rpc.call('/api', 'notifications/' + method, { args }, signal);
        if (!r.ok) throw Error(r.error?.code || 'rpc');
        return r.value;
      }
      const list = (query, signal) => call('list', { query }, signal);
      const showPage = (p, path) => { stack = path; publish({ rows: p.items, next: p.nextBefore, previous: path.length > 0, paging: false }); };
      async function navigate(path) {
        target = path; page?.abort(); const request = page = new AbortController();
        if (!path.length) { if (home) showPage(home, []); return; }
        publish({ paging: true, failed: false });
        try {
          const result = await list({ before: path.at(-1) }, request.signal);
          if (!request.signal.aborted) showPage(result, path);
        } catch { if (!request.signal.aborted) { target = stack; publish({ paging: false, failed: true }); } }
      }
      function dismiss() { win.clearTimeout(bannerTimer); publish({banner:null}); }
      async function showLive(p,request) {
        const item=p.latestUnread;
        if (!item || win.document.hidden || s.open) return;
        try {
          if (!await claim(win,p.inboxId,item.id) || request.signal.aborted || disposed || win.document.hidden || s.open || home?.latestUnread?.id!==item.id) return;
          win.clearTimeout(bannerTimer); publish({banner:item}); bannerTimer=win.setTimeout(dismiss,7000);
        } catch { /* Storage unavailable: retain the bell/list instead of replaying. */ }
      }
      async function sync(request) {
        try {
          let cursor;
          while (!request.signal.aborted) {
            const p = await list(cursor === undefined ? {} : { since: cursor }, request.signal);
            if (request.signal.aborted) return;
            if (typeof p.revision !== 'string' || !p.revision) throw Error('revision');
            const changed = rev !== p.revision, previousTop=home?.items[0]?.id ?? 0;
            const live = cursor !== undefined && p.inboxId === home?.inboxId && p.latestUnread?.id > previousTop;
            cursor = rev = p.revision; home = p; backoff = 800;
            if (changed || s.status !== 'ready') {
              if (s.banner && s.banner.id !== p.latestUnread?.id) dismiss();
              publish({ status: 'ready', count: p.unreadCount, total: p.totalCount ?? null, retention: p.retention ?? null });
              if (live) void showLive(p,request);
              if (target.length) void navigate(target); else showPage(p, []);
            }
          }
        } catch (err) {
          if (request.signal.aborted) return;
          if (/remote-access\/denied|HTTP (401|403)\b/.test(err.message)) {
            page?.abort(); action?.abort(); home = rev = undefined; target = stack = []; win.clearTimeout(bannerTimer);
            publish({ open:false, rows:[], next:null, previous:false, count:0, banner:null, marking:false, paging:false });
          }
          publish({ status: 'offline', count: null, banner: null }); timer = win.setTimeout(restart, backoff); backoff = Math.min(backoff * 2, 15000);
        }
      }
      function restart() { if (disposed) return; win.clearTimeout(timer); watch?.abort(); watch = new AbortController(); void sync(watch); }
      function visible() { if (!win.document.hidden) restart(); }
      async function mark(id) {
        if (s.status !== 'ready' || s.marking || disposed) return;
        const req = action = new AbortController(); publish({ marking: true, failed: false, feedback: null });
        try { const result = await call(id == null ? 'markAllRead' : 'markRead', id == null ? {} : { id }, req.signal); if (!req.signal.aborted) { publish({feedback:result.changed ? (id == null ? 'savedAll' : 'saved') : 'unchanged'}); restart(); } }
        catch { if (!req.signal.aborted) publish({ failed: true }); }
        finally { if (!req.signal.aborted) publish({ marking: false }); }
      }
      async function clear(question) {
        if (s.status !== 'ready' || s.marking || disposed || !win.confirm(question)) return;
        const req = action = new AbortController(); publish({ marking: true, failed: false, feedback: null });
        try { const result = await call('clearRead', {}, req.signal); if (!req.signal.aborted) { publish({feedback:result.changed ? 'cleared' : 'nothing'}); target = []; restart(); } }
        catch { if (!req.signal.aborted) publish({ failed: true }); }
        finally { if (!req.signal.aborted) publish({ marking: false }); }
      }
      function offline() { watch?.abort(); win.clearTimeout(timer); publish({status:'offline', count:null, banner:null}); }
      win.addEventListener('offline', offline); win.addEventListener('online', restart); win.addEventListener('pageshow', restart); win.document.addEventListener('visibilitychange', visible); restart();
      return { state, restart, mark, clear, open() { publish({ open: true, failed: false, feedback:null }); }, viewBanner(b) {
          // Use the clicked card, not a potentially newer banner. An exclusive cursor
          // positions the selected record first, even when it lies outside page one.
          dismiss(); publish({open:true, failed:false,feedback:null});
          if (home?.items[0]?.id === b.id) return navigate([]);
          const path = [b.id + 1]; showPage({items:[b], nextBefore:null},path); return navigate(path);
        }, close() { publish({ open: false }); void navigate([]); },
        dismiss,
        older() { if (!s.paging && s.next) return navigate([...stack, s.next]); }, newer() { if (!s.paging) return navigate(stack.slice(0,-1)); },
        dispose() { disposed = true; watch?.abort(); page?.abort(); action?.abort(); win.clearTimeout(timer); win.clearTimeout(bannerTimer); listeners.clear(); win.removeEventListener('offline', offline); win.removeEventListener('online', restart); win.removeEventListener('pageshow', restart); win.document.removeEventListener('visibilitychange', visible); },
      };
    }
    const css = `
      .dsh-n-bell,.dsh-n button{cursor:pointer;font:inherit;color:inherit;border:0;border-radius:8px;background:transparent;padding:7px 10px;min-height:32px}
      .dsh-n-bell{display:inline-grid;place-items:center;position:relative;width:28px;height:28px;min-height:28px;padding:0;border-radius:6px;color:var(--dsw-alias-label-secondary)}
      .dsh-n-bell:hover{background:var(--dsw-alias-interactive-bg-hover);color:var(--dsw-alias-label-primary)} .dsh-n button:hover{background:var(--dsw-alias-bg-layer-2)} .dsh-n button:disabled{opacity:.55;cursor:default}
      .dsh-n-badge{position:absolute;inset:-3px -4px auto auto;border-radius:10px;padding:0 4px;line-height:15px;font-size:10px;font-weight:700;background:var(--dsw-alias-brand-primary);color:var(--dsw-alias-bg-base)}
      .dsh-n{box-sizing:border-box;font:inherit;font-size:14px;line-height:1.45;color:var(--dsw-alias-label-primary);background:var(--dsw-alias-bg-overlay);border:1px solid var(--dsw-alias-border-l2);border-radius:12px;overflow-wrap:anywhere;pointer-events:auto}
      .dsh-n-banner{position:absolute;inset-block-start:var(--dsh-frame-overlay-top,16px);inset-inline-end:12px;width:min(360px,calc(100% - 24px));padding:12px}
      .dsh-n-dialog{position:fixed;margin:auto;padding:0;width:min(500px,calc(100vw - 24px));max-height:min(76dvh,660px);overflow:auto;overscroll-behavior:contain}
      .dsh-n-dialog::backdrop{background:color-mix(in srgb,var(--dsw-alias-label-primary) 28%,transparent)}
      .dsh-n header,.dsh-n footer,.dsh-n-tools{display:flex;align-items:center;justify-content:space-between;gap:6px;flex-wrap:wrap}
      .dsh-n header,.dsh-n footer,.dsh-n article,.dsh-n-msg{padding:12px 16px;margin:0}.dsh-n header{position:sticky;top:0;background:var(--dsw-alias-bg-overlay);border-bottom:1px solid var(--dsw-alias-border-l1)}
      .dsh-n h2,.dsh-n h3{margin:0;font-size:1em}.dsh-n h2{font-size:1.12em}.dsh-n article+article{border-top:1px solid var(--dsw-alias-border-l1)}
      .dsh-n small{color:var(--dsw-alias-label-secondary)}.dsh-n p{white-space:pre-wrap;margin:6px 0}.dsh-n a{color:var(--dsw-alias-brand-primary)}.dsh-n-banner h3,.dsh-n-banner p{display:-webkit-box;-webkit-box-orient:vertical;-webkit-line-clamp:2;overflow:hidden}
      .dsh-n-bell,.dsh-n button,.dsh-n a{touch-action:manipulation}.dsh-n-dialog{scroll-padding-block-start:72px}.dsh-n :focus-visible,.dsh-n-bell:focus-visible{outline:2px solid var(--dsw-alias-brand-primary);outline-offset:2px}
      @media(any-pointer:coarse){.dsh-n-bell,.dsh-n button,.dsh-n a{box-sizing:border-box;min-width:44px;min-height:44px}.dsh-n a{display:inline-flex;align-items:center}}
    `;
    const btn = (text, fn, opts = {}) => h('button', { type:'button', onClick:fn, ...opts }, text);
    function Bell({ t, useInbox, api }) {
      const count = useInbox(s => s.count); const label = `${t('center')} · ${count == null ? t('unknown') : `${t('unread')} ${count}`}`;
      return h('button', { id:'dsh-notices-trigger', type:'button', className:'dsh-n-bell', onClick:api.open, title:label, 'aria-label':label, 'aria-haspopup':'dialog' },
        h('svg',{width:20,height:20,viewBox:'0 0 24 24',fill:'none',stroke:'currentColor',strokeWidth:1.53,'aria-hidden':true},h('path',{d:'M5 17c2-2 2-4 2-7a5 5 0 0 1 10 0c0 3 0 5 2 7H5ZM10 20a2.5 2.5 0 0 0 4 0',strokeLinejoin:'round',strokeLinecap:'round'})), count>0 && h('span',{className:'dsh-n-badge','aria-hidden':true},count>99?'99+':count));
    }
    function Panel({ t, api, s }) {
      const ref = useRef(null);
      useEffect(() => { const el=ref.current; el.showModal(); return () => { el.close(); if (!document.activeElement || document.activeElement===document.body) document.getElementById('dsh-notices-trigger')?.focus(); }; }, []);
      const rows = s.rows.map(n => {
        const link = safeLink(n.url), date = new Date(n.createdAt);
        return h('article',{key:n.id}, h('div',{className:'dsh-n-tools'}, h('h3',null,n.title), h('small',null,t(n.readAt==null?'unread':'read'))),
          h('small',null,h('time',{dateTime:date.toISOString()},date.toLocaleString(document.documentElement.lang || undefined))), n.body && h('p',null,n.body),
          h('div',{className:'dsh-n-tools'}, link && h('a',{href:link,target:'_blank',rel:'noopener noreferrer','aria-label':`${t('link')} · ${n.title} · ${new URL(link).host}`},t('link'),' · ',new URL(link).host), n.readAt==null && btn(t('mark'),()=>api.mark(n.id),{disabled:s.marking||s.status!=='ready','aria-label':`${t('mark')} · ${n.title}`})));
      });
      return h('dialog',{ref,className:'dsh-n dsh-n-dialog','aria-labelledby':'dsh-n-title',onCancel:e=>{e.preventDefault();api.close();}},
        h('header',null,h('h2',{id:'dsh-n-title'},t('center')),btn(t('close'),api.close,{autoFocus:true})),
        h('div',{className:'dsh-n-tools dsh-n-msg'},h('span',null,s.count==null?t('unknown'):`${t('unread')} · ${s.count}`),h('span',{className:'dsh-n-tools'},btn(t('all'),()=>api.mark(),{disabled:!s.count||s.marking}),btn(t('clear'),()=>api.clear(t('clearConfirm')),{disabled:s.status!=='ready'||s.marking||s.total==null||s.total<=(s.count??0)}))),
        h('div',{role:'status','aria-live':'polite'},(s.marking||s.feedback) && h('p',{className:'dsh-n-msg'},t(s.marking?'saving':s.feedback))),
        s.status==='offline' && h('div',{className:'dsh-n-msg',role:'status'},t('offline'),' ',s.rows.length>0 && t('cache'),' ',btn(t('retry'),api.restart)), s.failed && h('div',{className:'dsh-n-msg',role:'alert'},t('failed')),
        !rows.length && s.status!=='offline' && h('div',{className:'dsh-n-msg',role:'status'},t(s.status==='loading'?'loading':'empty')),
        rows, (s.previous || s.next) && h('footer',null,btn(t('newer'),api.newer,{disabled:s.paging||!s.previous}),btn(t('older'),api.older,{disabled:s.paging||!s.next})),
        s.retention && h('p',{className:'dsh-n-msg'},h('small',null,t('policy').replace('{days}',s.retention.readDays).replace('{max}',s.retention.maxItems))));
    }
    function Overlay({ t, useInbox, api }) {
      const s = useInbox(s => s), b = s.banner;
      return h(require('react').Fragment,null,h('style',null,css), s.open ? h(Panel,{t,api,s}) : b && h('aside',{className:'dsh-n dsh-n-banner','aria-label':t('center')},
        h('div',{role:'status'},h('small',null,t('unread'),' · ',s.count),h('h3',null,b.title),b.body && h('p',null,b.body)),h('div',{className:'dsh-n-tools'},btn(t('view'),()=>api.viewBanner(b),{'aria-label':`${t('view')} · ${b.title}`}),btn('×',api.dismiss,{'aria-label':t('dismiss'),title:t('dismiss')}))));
    }
    return { inject:['slots','locale','connection'], apply(ctx) {
      ctx.effect(() => ctx.locale.register(ns,copy)); let api;
      ctx.effect(() => { api=inbox(ctx.connection.rpc,window); return api.dispose; });
      for(const [name,component] of [['conversation.session.header.utilities',Bell],['shell.overlay',Overlay]]) ctx.slots.inject(name,()=>ctx.slots.register({ name,id:ns,order:component===Bell?-1000:50,locale:ns,inject:()=>({hooks:{inbox:api.state},api}) },component));
    } };
  },
});
