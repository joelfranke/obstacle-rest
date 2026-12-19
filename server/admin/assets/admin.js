(function () {
  'use strict';

  function escapeHtml(value) {
    return String(value == null ? '' : value)
      .replace(/&/g, '&amp;')
      .replace(/</g, '&lt;')
      .replace(/>/g, '&gt;')
      .replace(/"/g, '&quot;')
      .replace(/'/g, '&#39;');
  }

  async function api(method, path, body) {
    const opts = {
      method: method,
      credentials: 'same-origin',
      headers: {},
    };
    if (body !== undefined) {
      opts.headers['Content-Type'] = 'application/json';
      opts.body = JSON.stringify(body);
    }
    const res = await fetch(path, opts);
    if (res.status === 401 && !path.startsWith('/admin/api/login')) {
      const next = encodeURIComponent(location.pathname + location.search);
      location.href = '/admin/login?next=' + next;
      throw new Error('Session expired');
    }
    let data = null;
    const ct = res.headers.get('content-type') || '';
    if (ct.includes('application/json')) {
      data = await res.json();
    } else {
      data = await res.text();
    }
    if (!res.ok) {
      const msg = (data && data.message) ? data.message : ('Request failed (' + res.status + ')');
      const err = new Error(msg);
      err.status = res.status;
      err.data = data;
      throw err;
    }
    return data;
  }

  function ensureToastContainer() {
    let el = document.getElementById('toast-container');
    if (!el) {
      el = document.createElement('div');
      el.id = 'toast-container';
      el.className = 'toast-container';
      document.body.appendChild(el);
    }
    return el;
  }

  function toast(message, type) {
    const container = ensureToastContainer();
    const div = document.createElement('div');
    div.className = 'toast ' + (type || 'info');
    div.textContent = message;
    container.appendChild(div);
    setTimeout(function () {
      div.remove();
    }, 4000);
  }

  function renderHeader(activeKey) {
    const navItems = [
      { key: 'dashboard', label: 'Dashboard', href: '/admin/' },
      { key: 'registrations', label: 'Registrations', href: '/admin/registrations' },
      { key: 'scoring', label: 'Scoring', href: '/admin/scoring' },
      { key: 'obstacles', label: 'Obstacles', href: '/admin/obstacles' },
      { key: 'config', label: 'Config Files', href: '/admin/config' },
    ];
    const linksHtml = navItems
      .map(function (item) {
        const cls = item.key === activeKey ? 'active' : '';
        return '<a href="' + item.href + '" class="' + cls + '">' + item.label + '</a>';
      })
      .join('');

    if (!document.querySelector('link[rel="shortcut icon"], link[rel="icon"]')) {
      const icon = document.createElement('link');
      icon.rel = 'shortcut icon';
      icon.href = '/admin/assets/favicon.jpeg';
      document.head.appendChild(icon);
    }

    const header = document.createElement('header');
    header.className = 'admin-header';
    header.innerHTML =
      '<div class="admin-header-inner">' +
        '<a class="brand" href="/admin/">' +
          '<img class="brand-logo" src="/admin/assets/goliathon-logo.png" alt="Goliathon">' +
          '<span class="brand-tag">Admin</span>' +
        '</a>' +
        '<nav class="nav-links">' + linksHtml + '</nav>' +
        '<div class="nav-actions">' +
          '<button type="button" class="btn btn-ghost btn-sm" id="admin-logout-btn">Sign out</button>' +
        '</div>' +
      '</div>';

    document.body.insertBefore(header, document.body.firstChild);

    const logoutBtn = document.getElementById('admin-logout-btn');
    if (logoutBtn) {
      logoutBtn.addEventListener('click', async function () {
        try {
          await api('POST', '/admin/api/logout');
        } catch (e) {
          // ignore
        }
        location.href = '/admin/login';
      });
    }
  }

  function openModal(title, bodyHtml, footerHtml) {
    let backdrop = document.getElementById('admin-modal-backdrop');
    if (!backdrop) {
      backdrop = document.createElement('div');
      backdrop.id = 'admin-modal-backdrop';
      backdrop.className = 'modal-backdrop';
      backdrop.innerHTML =
        '<div class="modal-box" role="dialog" aria-modal="true">' +
          '<div class="modal-header">' +
            '<h2 id="admin-modal-title"></h2>' +
            '<button type="button" class="btn btn-sm" id="admin-modal-close">Close</button>' +
          '</div>' +
          '<div id="admin-modal-body"></div>' +
          '<div class="modal-footer" id="admin-modal-footer"></div>' +
        '</div>';
      document.body.appendChild(backdrop);
      backdrop.addEventListener('click', function (e) {
        if (e.target === backdrop) closeModal();
      });
      document.getElementById('admin-modal-close').addEventListener('click', closeModal);
    }
    document.getElementById('admin-modal-title').textContent = title;
    document.getElementById('admin-modal-body').innerHTML = bodyHtml;
    const footer = document.getElementById('admin-modal-footer');
    if (footerHtml) {
      footer.innerHTML = footerHtml;
      footer.style.display = 'flex';
    } else {
      footer.innerHTML = '';
      footer.style.display = 'none';
    }
    backdrop.classList.add('open');
  }

  function closeModal() {
    const backdrop = document.getElementById('admin-modal-backdrop');
    if (backdrop) backdrop.classList.remove('open');
  }

  window.Admin = {
    api: api,
    toast: toast,
    escapeHtml: escapeHtml,
    renderHeader: renderHeader,
    openModal: openModal,
    closeModal: closeModal,
  };
})();
