import assert from 'node:assert/strict';
import test from 'node:test';
import vm from 'node:vm';
import { accountIdentityScript, extractCookieAccountIdentity, hasAuthenticationCookies } from '../src/infrastructure/browser/authenticated-session.js';
import { isPlaceholderProfileLabel } from '../src/domain/browser-profile.js';

test('authentication requires both current-origin cookies and rejects expiry, empty values and unrelated hosts', () => {
  const facebook = ['c_user', 'xs'].map(name => ({ name, value: 'local-test', domain: '.facebook.com', expirationDate: 2000 }));
  const threads = ['sessionid', 'ds_user_id'].map(name => ({ name, value: 'local-test', domain: '.threads.com' }));
  assert.equal(hasAuthenticationCookies('facebook', facebook, 1000), true);
  assert.equal(hasAuthenticationCookies('threads', threads, 1000), true);
  assert.equal(hasAuthenticationCookies('facebook', facebook, 3000), false);
  assert.equal(hasAuthenticationCookies('facebook', facebook.slice(0, 1), 1000), false);
  assert.equal(hasAuthenticationCookies('threads', threads.map(c => ({ ...c, value: '' }))), false);
  for (const domain of ['.threads.net', '.instagram.com', '.api.threads.com', '.threads.com.evil.invalid']) {
    assert.equal(hasAuthenticationCookies('threads', threads.map(c => ({ ...c, domain }))), false);
  }
  assert.equal(hasAuthenticationCookies('threads', [threads[0]!, { ...threads[1]!, domain: '.threads.net' }]), false);
});

test('cookie account identity extracts username or fallback ID only when authenticated', () => {
  assert.equal(extractCookieAccountIdentity('facebook', [{ name: 'c_user', value: '1000123', domain: '.facebook.com' }]), null);
  assert.deepEqual(extractCookieAccountIdentity('facebook', [
    { name: 'c_user', value: '1000123', domain: '.facebook.com' },
    { name: 'xs', value: 'secret', domain: '.facebook.com' },
  ]), { accountId: '1000123', accountName: 'Facebook #1000123', source: 'COOKIE_ID' });
  assert.deepEqual(extractCookieAccountIdentity('threads', [
    { name: 'sessionid', value: 'secret', domain: '.threads.com' },
    { name: 'ds_user_id', value: '998877', domain: '.threads.com' },
    { name: 'ds_user', value: 'minh.anh', domain: '.threads.com' },
  ]), { accountId: '998877', accountName: '@minh.anh', source: 'COOKIE_NAME' });
  assert.deepEqual(extractCookieAccountIdentity('facebook', [
    { name: 'c_user', value: 'local-test', domain: '.facebook.com' },
    { name: 'xs', value: 'local-test', domain: '.facebook.com' },
  ]), { accountId: null, accountName: null, source: null });
});

test('accountIdentityScript extracts Facebook CurrentUserInitialData and Threads viewer or nav handle', () => {
  const runScript = (script: string, scripts: { type?: string; textContent: string }[], links: { href: string; label?: string }[] = []) => {
    const document = {
      querySelectorAll(selector: string) {
        if (selector.includes('script')) return scripts;
        if (selector.includes('/@')) return links.map(link => ({ getAttribute: (name: string) => name === 'href' ? link.href : null }));
        return links.map(link => ({ getAttribute: (name: string) => name === 'aria-label' ? (link.label ?? null) : null, textContent: link.label ?? '' }));
      },
    };
    return vm.runInNewContext(script, { document });
  };

  assert.equal(
    runScript(accountIdentityScript('facebook'), [
      { type: 'application/json', textContent: '{"require":[["CurrentUserInitialData",[],{"USER_ID":"100","NAME":"Nguy\\u1ec5n V\\u0103n A"},270]]}' },
    ]),
    'Nguyễn Văn A',
  );
  assert.equal(
    runScript(accountIdentityScript('threads', '42'), [
      { type: 'application/json', textContent: '{"user":{"pk":"42","username":"linh.threads","full_name":"Linh Trần"}}' },
    ]),
    'Linh Trần (@linh.threads)',
  );
  assert.equal(
    runScript(accountIdentityScript('threads'), [], [{ href: '/@minh_nguyen?hl=vi' }]),
    '@minh_nguyen',
  );
});

test('isPlaceholderProfileLabel distinguishes default or ID fallback labels from real account names', () => {
  for (const label of ['FindLink Facebook', 'FindLink Threads 2', 'Facebook #1000123', 'Threads #99']) {
    assert.equal(isPlaceholderProfileLabel(label), true, label);
  }
  for (const label of ['Nguyễn Văn A', '@minh.anh', 'Linh Trần (@linh.threads)']) {
    assert.equal(isPlaceholderProfileLabel(label), false, label);
  }
});
