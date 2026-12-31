import { Injectable } from '@nestjs/common';

/**
 * Builds the lightweight (<2.5KB) browser SDK served at `/<slug>/_bub/sdk.js`.
 * Automatically resolves its base path so sites work identically on
 * `https://site.bubai.app/<slug>/` and `/__site/<slug>/`.
 */
@Injectable()
export class SiteClientSdkPolicy {
  static buildJs(slug: string, pathPrefix: string): string {
    const normalizedPrefix = pathPrefix.replace(/\/+$/, '');
    const basePath = `${normalizedPrefix}/${encodeURIComponent(slug)}`;
    return `/* BubAI Site Client SDK v1 */
(function (global) {
  var BASE = ${JSON.stringify(basePath)};

  async function request(path, options) {
    var init = Object.assign({ credentials: 'same-origin', headers: {} }, options || {});
    if (init.body !== undefined && typeof init.body !== 'string') {
      init.body = JSON.stringify(init.body);
      init.headers = Object.assign({ 'Content-Type': 'application/json' }, init.headers);
    }
    var res = await fetch(BASE + path, init);
    var data = await res.json().catch(function () { return null; });
    if (!res.ok) {
      var err = new Error((data && (data.error || data.message)) || ('Request failed (' + res.status + ')'));
      err.status = res.status;
      err.code = data && data.code;
      throw err;
    }
    return data;
  }

  function encodeParams(obj) {
    if (!obj) return '';
    var qs = new URLSearchParams();
    Object.keys(obj).forEach(function (k) {
      var v = obj[k];
      if (v !== undefined && v !== null && v !== '') qs.set(k, String(v));
    });
    var s = qs.toString();
    return s ? '?' + s : '';
  }

  var sdk = {
    slug: ${JSON.stringify(slug)},
    baseUrl: BASE,
    me: function () {
      return request('/api/me', { method: 'GET' });
    },
    table: function (name) {
      var seg = '/api/tables/' + encodeURIComponent(name);
      return {
        list: function (opts) {
          return request(seg + encodeParams(opts), { method: 'GET' });
        },
        insert: function (row) {
          return request(seg, { method: 'POST', body: row });
        },
        update: function (id, patch) {
          return request(seg + '/' + encodeURIComponent(String(id)), { method: 'PATCH', body: patch });
        },
        remove: function (id) {
          return request(seg + '/' + encodeURIComponent(String(id)), { method: 'DELETE' });
        }
      };
    },
    query: function (name, params) {
      return request('/api/query/' + encodeURIComponent(name), {
        method: 'POST',
        body: { params: Array.isArray(params) ? params : [] }
      });
    }
  };

  global.bubSite = sdk;
})(typeof window !== 'undefined' ? window : globalThis);
`;
  }
}
