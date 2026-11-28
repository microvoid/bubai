import assert from 'node:assert/strict';
import { BubaiClient } from '../../packages/chat-client/src';
import {
  mobileCommunityRoster, mobileCreateOrganization, mobileGetSession, mobileInviteDecision,
  mobileInviteMember, mobileListOrganizations,
} from '../../apps/mobile/src/services/auth';
import { accountLink, registerTestUser } from '../e2e/account-mailbox';

import type { ParityContext } from './parity-context';

type Device = { user_code: string; device_code: string };
type State = { guestToken: string; guestId: string; guestOrg: string; signupEmail?: string; device?: Device; inviteId?: string };
const fixtures = new Map<string, State>();

export async function prepareAuth(ctx: ParityContext) {
  const { strictUrl, owner } = ctx;
  assert.equal(new URL(strictUrl).hostname, '127.0.0.1', 'Use a disposable local auth server');
  const suffix = crypto.randomUUID().slice(0, 12);
  const guestEmail = 'tour-guest-' + suffix + '@example.test';
  const guest = await registerTestUser(strictUrl, guestEmail, 'Tour Guest', 'Guest-password-1234', ctx.readMail);
  assert.ok(guest.ok);
  const { token, user } = await guest.json() as { token: string; user: { id: string } };
  const org = await mobileCreateOrganization(strictUrl, token, 'Tour Invitation', 'tour-invitation-' + suffix);
  const invite = await mobileInviteMember(strictUrl, owner.token, owner.organizationId, guestEmail);
  await mobileInviteDecision(strictUrl, token, invite.id, true);
  const client = new BubaiClient({ baseUrl: strictUrl, token: owner.token });
  const { channel } = await client.createChannel({ name: 'tour-roster', userId: owner.userId });
  await client.upsertChannelMember(channel.id, { userId: user.id });
  fixtures.set(strictUrl, { guestToken: token, guestId: user.id, guestOrg: org.id });
  ctx.onCleanup(() => { fixtures.delete(strictUrl); });
  return { TOUR_ROSTER_CHANNEL: channel.id };
}

export async function handleAuth(request: Request, ctx: ParityContext) {
  const path = new URL(request.url).pathname;
  if (!path.startsWith('/auth/')) return null;
  if (request.method !== 'POST') return new Response(null, { status: 405 });
  const state = fixtures.get(ctx.strictUrl);
  assert.ok(state, 'Auth fixture was not prepared');
  const { strictUrl, owner } = ctx;
  const done = () => Response.json({ ok: true });
  const client = new BubaiClient({ baseUrl: strictUrl, token: owner.token });

  switch (path) {
    case '/auth/signup-address':
      state.signupEmail = 'tour-register-' + crypto.randomUUID().slice(0, 10) + '@example.test';
      return Response.json({ email: state.signupEmail });
    case '/auth/signup-verify': {
      assert.ok(state.signupEmail);
      const link = await accountLink(ctx.readMail, state.signupEmail, 'verify');
      assert.equal(new URL(link).origin, strictUrl);
      const verified = await fetch(link, { redirect: 'manual' });
      assert.ok(verified.ok || verified.status === 302, 'Registration email verification failed');
      return done();
    }
    case '/auth/signup-account':
      assert.ok(state.signupEmail);
      return Response.json({ email: state.signupEmail });
    case '/auth/owner-otp': {
      const prefix = '[bubai-auth][otp] type=sign-in email=' + owner.email + ' otp=';
      const otp = ctx.readMail().split('\n').findLast(line => line.startsWith(prefix))?.slice(prefix.length).trim();
      assert.match(otp ?? '', /^[0-9]{6}$/, 'No sign-in email for the fixture owner');
      return Response.json({ otp });
    }
    case '/auth/status-saved': {
      const { status } = await client.getProfileStatus();
      assert.ok(status);
      assert.equal(status.text, '开会中');
      assert.ok(status.expiresAt > Date.now() + 7 * 3600_000 && status.expiresAt <= Date.now() + 8 * 3600_000 + 1000);
      return done();
    }
    case '/auth/status-cleared':
      assert.equal((await client.getProfileStatus()).status, null);
      return done();
    case '/auth/member-promoted':
    case '/auth/member-removed': {
      const roster = await mobileCommunityRoster(strictUrl, owner.token, owner.organizationId);
      const guest = roster.members.find(row => row.userId === state.guestId);
      assert.equal(guest?.role, path.endsWith('promoted') ? 'admin' : undefined);
      return done();
    }
    case '/auth/device-request': {
      const response = await fetch(strictUrl + '/api/auth/device/code', {
        method: 'POST', headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ client_id: 'bubai-cli' }),
      });
      assert.ok(response.ok);
      state.device = await response.json() as Device;
      assert.ok(state.device.user_code && state.device.device_code);
      return Response.json({ code: state.device.user_code });
    }
    case '/auth/device-approved':
    case '/auth/device-denied': {
      assert.ok(state.device);
      const response = await fetch(strictUrl + '/api/auth/device/token', {
        method: 'POST', headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ client_id: 'bubai-cli', grant_type: 'urn:ietf:params:oauth:grant-type:device_code', device_code: state.device.device_code }),
      });
      const body = await response.json() as { access_token?: string; error?: string };
      if (path.endsWith('approved')) {
        assert.ok(response.ok && body.access_token, 'CLI did not receive its approved token');
        assert.equal((await mobileGetSession(strictUrl, body.access_token))?.user.id, owner.userId);
      } else {
        assert.equal(body.error, 'access_denied');
        assert.equal(body.access_token, undefined);
      }
      return done();
    }
    case '/auth/invite-create': {
      const invite = await mobileInviteMember(strictUrl, state.guestToken, state.guestOrg, owner.email);
      state.inviteId = invite.id;
      return Response.json({ id: invite.id });
    }
    case '/auth/invite-declined':
    case '/auth/invite-accepted': {
      assert.ok(state.inviteId);
      const roster = await mobileCommunityRoster(strictUrl, state.guestToken, state.guestOrg);
      const invitation = roster.invitations.find(row => row.id === state.inviteId);
      assert.equal(invitation?.status, path.endsWith('accepted') ? 'accepted' : 'rejected');
      const orgs = await mobileListOrganizations(strictUrl, owner.token);
      assert.equal(orgs.some(org => org.id === state.guestOrg), path.endsWith('accepted'));
      return done();
    }
    default: return new Response(null, { status: 404 });
  }
}
