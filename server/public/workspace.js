(function () {
  'use strict';

  var board = '/admin/work';
  var boardKey = 'rigs-work-board';
  var classPath = /^\/admin\/c\/(\d+)(?:\/(?:work(?:\/money)?|photos|layout))?\/?$/;
  var modulePath = /^\/admin\/static\/(work|photos-admin|layout)\.js$/;
  var modules = new Map();
  var loading = new Map();
  var mounted;
  var view;
  var pending;
  var saving = false;
  var returning = false;
  var positions = new Map();
  var toastTimer;
  var editVersion = 0;

  function readBoard() {
    try { return JSON.parse(sessionStorage.getItem(boardKey)); } catch (e) { return null; }
  }

  function boardUrl(url) {
    var u = new URL(url, location.href);
    if (u.origin !== location.origin || !['/admin', board].includes(u.pathname)) return '';
    var params = new URLSearchParams();
    ['year', 'half', 'by', 'sort'].forEach(function (name) {
      if (u.searchParams.has(name)) params.set(name, u.searchParams.get(name));
    });
    return u.pathname + (params.size ? '?' + params : '');
  }

  function openDetails(root) {
    return Array.from(root.querySelectorAll('details[id]'), function (el) { return [el.id, el.open]; });
  }

  function restoreDetails(root, details) {
    var states = new Map(details);
    root.querySelectorAll('details[id]').forEach(function (el) {
      if (states.has(el.id)) el.open = states.get(el.id);
    });
  }

  function setupBoard() {
    var main = document.querySelector('main');
    var url = boardUrl(location.href);
    var query = main.querySelector('[data-wk-q]');
    var saved = readBoard();
    var clicked;
    function classLinks(pathname) {
      return Array.from(main.querySelectorAll('a[href]')).filter(function (link) {
        return link.origin === location.origin && link.pathname === pathname;
      });
    }

    if (saved && url === saved.url) {
      if (query) {
        query.value = saved.query;
        main.querySelectorAll('[data-f-school], [data-f-noprepay]').forEach(function (button) {
          var school = button.getAttribute('data-f-school');
          button.setAttribute('aria-pressed', String(school === null ? saved.noPrepay : saved.schools.includes(school)));
        });
        query.dispatchEvent(new Event('input'));
      }
      restoreDetails(main, saved.details);
      var restoring = true;
      function stopRestoring() { restoring = false; }
      function restorePosition() {
        if (!restoring) return;
        var link = saved.anchor && classLinks(saved.anchor.path)[saved.anchor.index];
        if (link && link.getClientRects().length) {
          window.scrollBy(0, link.getBoundingClientRect().top - saved.anchor.offset);
        } else {
          window.scrollTo(0, saved.scroll);
        }
      }
      ['wheel', 'touchstart', 'pointerdown', 'keydown'].forEach(function (event) {
        window.addEventListener(event, stopRestoring, { once: true, passive: true });
      });
      requestAnimationFrame(restorePosition);
      if (document.fonts) document.fonts.ready.then(restorePosition);
    }

    function save() {
      try {
        sessionStorage.setItem(boardKey, JSON.stringify({
          url: url, scroll: window.scrollY, query: query ? query.value : '',
          schools: Array.from(main.querySelectorAll('[data-f-school][aria-pressed=true]'), function (button) { return button.dataset.fSchool; }),
          noPrepay: Boolean(main.querySelector('[data-f-noprepay][aria-pressed=true]')),
          details: openDetails(main), anchor: clicked
        }));
      } catch (e) {}
    }
    main.addEventListener('click', function (e) {
      var link = e.target.closest('a[href]');
      if (!link || link.origin !== location.origin || !classPath.test(link.pathname)) return;
      clicked = { path: link.pathname, index: classLinks(link.pathname).indexOf(link), offset: link.getBoundingClientRect().top };
      save();
    });
    window.addEventListener('pagehide', save);
    // В браузерах с bfcache доска возвращается вместе с уже настроенными фильтрами.
  }

  function restoreBoardLink() {
    var saved = readBoard();
    var url = saved && boardUrl(saved.url);
    if (!url) return;
    document.querySelectorAll('[data-board-back], .ah__nav a[href="/admin/work"]').forEach(function (back) { back.href = url; });
  }

  function moduleUrl(url) {
    var u = new URL(url, location.href);
    return u.origin === location.origin && modulePath.test(u.pathname) ? u : null;
  }

  function pageModules(doc) {
    return Array.from(doc.querySelectorAll('body > script[src]'), function (script) {
      return moduleUrl(script.getAttribute('src'));
    }).filter(Boolean);
  }

  function ensureModule(url) {
    if (modules.has(url.pathname)) return Promise.resolve();
    if (loading.has(url.pathname)) return loading.get(url.pathname);
    var script = document.createElement('script');
    script.src = url.href;
    var ready = new Promise(function (resolve, reject) {
      script.onload = function () { modules.has(url.pathname) ? resolve() : reject(new Error('Не удалось открыть раздел')); };
      script.onerror = function () { reject(new Error('Не удалось загрузить раздел')); };
      document.head.appendChild(script);
    }).finally(function () { loading.delete(url.pathname); script.remove(); });
    loading.set(url.pathname, ready);
    return ready;
  }

  function refresh(href) {
    return load(href || location.href, 'replace');
  }

  function mount(urls) {
    if (mounted) mounted.abort();
    mounted = new AbortController();
    urls.forEach(function (url) {
      modules.get(url.pathname)?.(view.main, mounted.signal, refresh);
    });
    document.dispatchEvent(new Event('admin:mounted'));
  }

  function notice(message) {
    var toast = document.querySelector('.toast');
    toast.textContent = message;
    toast.classList.add('is-bad');
    toast.hidden = false;
    clearTimeout(toastTimer);
    toastTimer = setTimeout(function () { toast.hidden = true; }, 5000);
  }

  function matchesClass(url) {
    return url.origin === location.origin && classPath.exec(url.pathname)?.[1] === view.id;
  }

  function locked() {
    return saving || view.main.hasAttribute('data-workspace-busy') || Boolean(view.main.querySelector('[data-workspace-busy]'));
  }

  function allowNavigation() {
    if (locked()) { notice('Дождитесь завершения операции'); return false; }
    return !view.main.querySelector('form.is-dirty') || window.confirm('Уйти без сохранения изменений?');
  }

  function focusView() {
    var heading = view.main.querySelector('.cls-hub h1');
    heading.setAttribute('tabindex', '-1');
    heading.focus({ preventScroll: true });
  }

  async function load(href, mode, formData) {
    if (pending) pending.abort();
    var request = new AbortController();
    pending = request;
    var timedOut = false;
    var timer = setTimeout(function () { timedOut = true; request.abort(); }, 20000);
    var current = view;
    var url = new URL(href, location.href);
    var targetIndex = mode === 'pop' ? history.state?.rigsIndex : current.index;
    var replaced = mode === 'replace';
    var details = replaced ? openDetails(current.main) : [];
    var scroll = window.scrollY;
    var startedEditingAt = editVersion;
    if (mode !== 'pop') positions.set(current.index, scroll);
    current.main.setAttribute('aria-busy', 'true');
    try {
      var response = await fetch(url.href, {
        credentials: 'same-origin', cache: 'no-store', signal: request.signal,
        method: formData ? 'POST' : 'GET', body: formData
      });
      var nextUrl = response.redirected ? new URL(response.url) : (formData ? new URL(current.url) : url);
      if (response.redirected && nextUrl.origin === location.origin && !matchesClass(nextUrl)) {
        if (formData) {
          saving = false;
          current.main.querySelector('form.is-dirty')?.classList.remove('is-dirty');
        }
        location.assign(nextUrl.href);
        return;
      }
      if ((!response.ok && !(formData && response.status < 500)) ||
          !/text\/html/.test(response.headers.get('Content-Type') || '')) throw new Error('Не удалось получить страницу');
      var doc = new DOMParser().parseFromString(await response.text(), 'text/html');
      var next = doc.querySelector('main');
      if (!next || next.querySelector('[data-workspace-class]')?.dataset.workspaceClass !== current.id) {
        if (formData) throw new Error('Не удалось обновить страницу');
        location.assign(url.href);
        return;
      }
      var urls = pageModules(doc);
      await Promise.all(urls.map(ensureModule));
      if (request.signal.aborted) {
        if (timedOut) throw new Error('Время ожидания истекло');
        return;
      }
      if (!replaced && (locked() || editVersion !== startedEditingAt)) {
        notice('Вы остались в текущем разделе: есть изменения или идёт операция');
        if (mode === 'pop') revertPop(targetIndex);
        return;
      }

      var index = mode === 'push' ? current.index + 1 : (targetIndex ?? current.index);
      if (mode === 'push') {
        for (var key of positions.keys()) if (key >= index) positions.delete(key);
        history.pushState({ rigsIndex: index }, '', nextUrl.href);
      } else if (replaced) {
        history.replaceState({ rigsIndex: index }, '', nextUrl.href);
      }
      next = document.importNode(next, true);
      current.main.replaceWith(next);
      view = { main: next, id: current.id, index: index, url: nextUrl.href };
      document.title = doc.title;
      restoreBoardLink();
      if (replaced) restoreDetails(next, details);
      mount(urls);
      if (!replaced) focusView();
      var anchor = nextUrl.hash && document.getElementById(nextUrl.hash.slice(1));
      if (anchor && !replaced) anchor.scrollIntoView();
      else if (replaced || mode === 'pop') window.scrollTo(0, replaced ? scroll : positions.get(index) || 0);
      else next.querySelector('.cls-hub')?.scrollIntoView({ block: 'nearest' });
      if (replaced) next.querySelector('[role=alert], [role=status]')?.setAttribute('aria-live', 'polite');
    } catch (e) {
      if (request.signal.aborted && !timedOut) return;
      if (mode === 'pop') return revertPop(targetIndex);
      notice(formData ? 'Не удалось обновить страницу. Проверьте результат перед повтором.' : 'Не удалось открыть раздел. Попробуйте ещё раз.');
    } finally {
      clearTimeout(timer);
      if (pending === request) {
        pending = null;
        current.main.removeAttribute('aria-busy');
      }
    }
  }

  function revertPop(index) {
    if (!Number.isInteger(index) || index === view.index) {
      history.replaceState({ rigsIndex: view.index }, '', view.url);
      return;
    }
    returning = true;
    history.go(view.index - index);
  }

  function setupClass(hub) {
    view = { main: hub.closest('main'), id: hub.dataset.workspaceClass, index: history.state?.rigsIndex || 0, url: location.href };
    history.replaceState({ rigsIndex: view.index }, '', location.href);
    if ('scrollRestoration' in history) history.scrollRestoration = 'manual';
    restoreBoardLink();
    mount(pageModules(document));

    function trackEdit(e) { if (view.main.contains(e.target)) editVersion++; }
    document.addEventListener('input', trackEdit);
    document.addEventListener('change', trackEdit);
    document.addEventListener('click', function (e) {
      var link = e.target.closest('a[href]');
      if (!link || e.defaultPrevented || e.button !== 0 || e.metaKey || e.ctrlKey || e.shiftKey || e.altKey ||
          link.target || link.hasAttribute('download') || !view.main.contains(link)) return;
      var url = new URL(link.href);
      if (!matchesClass(url) || (url.pathname === location.pathname && url.hash)) return;
      e.preventDefault();
      if (url.href === location.href || !allowNavigation()) return;
      link.setAttribute('data-loading', '');
      load(url.href, 'push').finally(function () { link.removeAttribute('data-loading'); });
    });

    document.addEventListener('submit', function (e) {
      var form = e.target;
      var action = new URL(form.action);
      if (e.defaultPrevented || !view.main.contains(form) || form.method !== 'post' || form.target ||
          action.origin !== location.origin || !action.pathname.startsWith('/admin/c/' + view.id + '/') ||
          form.enctype !== 'application/x-www-form-urlencoded' || e.submitter?.hasAttribute('formaction')) return;
      e.preventDefault();
      if (locked()) return notice('Дождитесь завершения операции');
      if (Array.from(view.main.querySelectorAll('form.is-dirty')).some(function (other) { return other !== form; })) {
        return notice('Сначала сохраните изменения в другой форме');
      }
      var data = new FormData(form, e.submitter || undefined);
      var buttons = Array.from(form.querySelectorAll('button[type=submit]:enabled'));
      buttons.forEach(function (button) { button.disabled = true; });
      saving = true;
      var main = view.main;
      main.inert = true;
      load(action.href, 'replace', new URLSearchParams(data)).finally(function () {
        saving = false;
        main.inert = false;
        buttons.forEach(function (button) { button.disabled = false; });
      });
    });

    window.addEventListener('popstate', function (e) {
      if (returning) { returning = false; return; }
      var url = new URL(location.href);
      var before = new URL(view.url);
      if (url.pathname === before.pathname && url.search === before.search) {
        view.url = url.href;
        return;
      }
      if (!allowNavigation()) return revertPop(e.state?.rigsIndex);
      positions.set(view.index, window.scrollY);
      if (matchesClass(url)) load(url.href, 'pop');
    });
    window.addEventListener('beforeunload', function (e) {
      if (!locked()) return;
      e.preventDefault();
      e.returnValue = '';
    });
  }

  window.rigsWorkspace = {
    register: function (name, mountPage) {
      modules.set('/admin/static/' + name + '.js', mountPage);
    }
  };

  document.addEventListener('DOMContentLoaded', function () {
    var hub = document.querySelector('[data-workspace-class]');
    if (hub) setupClass(hub);
    else if (document.querySelector('[data-work-board]')) setupBoard();
  });
  document.addEventListener('submit', function (e) {
    if (e.defaultPrevented || !e.target.matches('form[action="/admin/logout"]')) return;
    try { sessionStorage.removeItem(boardKey); } catch (error) {}
  });
})();
