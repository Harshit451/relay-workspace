// Run node tests/membership.browser.mjs after npm run build. Uses local mongod and Chrome.
import assert from 'node:assert/strict';
import bcrypt from 'bcryptjs';
import express from 'express';
import { startRelayHarness } from './helpers/relayHarness.js';
import { withChrome } from './helpers/headlessChrome.js';
import { seedStarterChannels } from '../server/src/utils/seed.js';

const password = 'synthetic-browser-password';
const pixel = 'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAOYB1aoAAAAASUVORK5CYII=';
let checks = 0;
const pass = (name) => console.log(++checks, name);

async function login(open, base, user) {
  const page = await open(base);
  await page.resize(1280);
  await page.fill('input[type=email]', user.email);
  await page.fill('input[type=password]', password);
  await page.click('.auth-form button[type=submit]');
  await page.see('Connected in real time');
  await page.wait('document.querySelector(".channel-item.selected")?.innerText.includes("general")');
  return page;
}

async function confirm(page, label, reason) {
  await page.button(label);
  if (reason) await page.fill('dialog textarea', reason);
  await page.click('dialog .primary-button');
}

async function exercise(app, open) {
  const passwordHash = await bcrypt.hash(password, 4);
  const [owner, member] = await app.User.create(['Asha', 'Sam'].map((name) => ({
    name, email: name.toLowerCase() + '@example.invalid', initials: name[0], avatarColor: '#123456', passwordHash,
  })));
  const main = await app.Workspace.create({ name: 'Studio', createdBy: member._id, members: [
    { userId: owner._id, role: 'owner' }, { userId: member._id, role: 'member' },
  ] });
  const other = await app.Workspace.create({ name: 'Annex', createdBy: owner._id, members: [
    { userId: owner._id, role: 'owner' },
  ] });
  for (const workspace of [main, other]) await seedStarterChannels(app.Conversation, workspace._id);
  await app.User.updateMany({}, { workspaceId: main._id, workspaceName: main.name });
  const group = await app.Conversation.create({ name: 'Restricted team', type: 'group', workspaceId: main._id,
    memberIds: [member._id, owner._id], adminIds: [member._id] });
  const a = await login(open, app.base, owner);
  const b = await login(open, app.base, member);
  pass('Independent login, workspace bootstrap and live connections');
  await a.click('[aria-label="Close sidebar"]');
  await a.click('[aria-label="Open sidebar"]');
  await a.click('.primary-nav button:nth-child(2)');
  await a.wait('document.querySelectorAll(".membership-role").length === 2');
  assert.deepEqual(await a.evaluate('[...document.querySelectorAll(".membership-role")].map(x => x.innerText).sort()'), ['Member', 'Owner']);
  pass('Sidebar collapse, reopen and People role labels');
  await a.button('Invite someone');
  await a.see('Rotate code');
  await a.fill('.modal-form input[type=email]', 'pending@example.invalid');
  await a.button('Invite teammate');
  await a.see('Invitation sent');
  await a.click('[aria-label="Close"]');
  pass('Owner invitation controls and pending invite');
  await b.click('.primary-nav button:nth-child(2)');
  await b.button('Invite someone');
  await b.see('Joining by code is enabled');
  assert.equal(await b.evaluate('document.body.innerText.includes("Rotate code")'), false);
  await b.click('[aria-label="Close"]');
  pass('Member invitation controls exclude owner actions');
  await a.click('.workspace-switcher');
  await a.click('.workspace-option:not(.selected)');
  await a.wait('document.querySelector(".workspace-switcher").innerText.includes("Annex") && !document.querySelector(".sidebar").innerText.includes("Restricted team")');
  await a.click('.workspace-switcher');
  await a.click('.workspace-option:not(.selected)');
  await a.see('Restricted team');
  pass('Workspace isolation and switching back');
  await a.fill('.composer input[aria-label]', 'Studio public note');
  await a.evaluate(`(() => {
    const transfer = new DataTransfer();
    transfer.items.add(new File([Uint8Array.from(atob("${pixel}"), c => c.charCodeAt(0))], "sample.png", { type: "image/png" }));
    const input = document.querySelector("input[type=file]");
    input.files = transfer.files;
    input.dispatchEvent(new Event("change", { bubbles: true }));
  })()`);
  await a.wait('document.querySelector(".pending-uploads img")?.naturalWidth === 1');
  pass('Protected pending preview');
  await a.click('.send-button');
  await b.see('Studio public note');
  await b.wait('document.querySelector(".protected-attachment img")?.naturalWidth === 1');
  pass('Live delivery of public message and protected attachment');
  await a.click('.profile-chip');
  await a.wait('document.querySelector(".settings-content").textContent.includes("OwnerAsha")');
  await a.button('Workspace membership');
  await a.see('No membership activity yet.');
  assert.equal(await a.evaluate('[...document.querySelectorAll("dialog button")].filter(b => b.innerText === "Remove member").length'), 1);
  pass('Roster owner in settings, empty history and no self-removal');
  await b.resize(360);
  await b.command('Network.enable');
  await b.command('Network.setBlockedURLs', { urls: ['*/api/membership/history*'] });
  await b.click('.workspace-switcher');
  await b.button('Workspace membership');
  await b.see('Could not reach the server');
  await b.command('Network.setBlockedURLs', { urls: [] });
  await b.button('Retry');
  await b.see('Your access remains active');
  pass('Failed history fetch and retry');
  assert.equal(await b.evaluate('document.querySelector("dialog").innerText.includes("Remove member")'), false);
  await b.wait('document.querySelector("dialog").scrollWidth <= document.querySelector("dialog").clientWidth && document.querySelector("dialog").offsetWidth <= innerWidth');
  pass('Mobile access, member-only controls and width');
  await b.button('Request to leave');
  await b.wait('document.activeElement.matches("textarea") && document.activeElement.maxLength === 500');
  await b.command('Input.dispatchKeyEvent', { type: 'keyDown', key: 'Escape', code: 'Escape', windowsVirtualKeyCode: 27 });
  await b.wait('!document.querySelector("dialog form") && document.querySelector("dialog[open]")');
  pass('Reason focus, length and keyboard dismissal');
  await b.button('Request to leave');
  await b.fill('dialog textarea', 'First request');
  await b.evaluate('document.querySelector("dialog .primary-button").click()');
  await b.evaluate('document.querySelector("dialog .primary-button")?.click()');
  await b.see('Leave request sent.');
  await a.see('First request');
  await a.see('Pending leave requests (1)');
  await b.see('Pending leave requests (1)');
  assert.equal(await b.evaluate('document.querySelector("dialog").innerText.includes("Request to leave")'), false);
  assert.equal(await app.MembershipDecision.countDocuments({ status: 'pending' }), 1);
  pass('Request, pending status and live owner queue');
  await confirm(b, 'Cancel request');
  await a.see('Leave request · cancelled');
  await b.see('Leave request cancelled.');
  pass('Cancellation updates both views');
  await confirm(b, 'Request to leave', 'Second request');
  await a.see('Second request');
  await confirm(a, 'Reject', 'Please finish handover');
  await b.see('Please finish handover');
  await b.see('Leave request · rejected');
  pass('Rejection with decision reason reconciles live');
  await a.click('dialog [aria-label=Close]');
  await a.click('[aria-label=Notifications]');
  await a.see('A member requested to leave');
  await a.click('[aria-label=Close]');
  await a.click('.workspace-switcher');
  await a.button('Workspace membership');
  pass('Owner notifications');
  await confirm(a, 'Remove member', 'Blocked attempt');
  await a.see('promote another eligible');
  assert.equal(await app.Workspace.countDocuments({ _id: main._id, 'members.userId': member._id }), 1);
  await a.button('Back');
  pass('Last private group administrator blocks removal');
  await confirm(b, 'Request to leave', 'Ready to leave');
  await a.see('Ready to leave');
  await confirm(a, 'Approve');
  await a.see('promote another eligible');
  await a.button('Back');
  pass('Last administrator also blocks approval');
  const promote = await app.request('/api/conversations/' + group._id + '/members/' + owner._id + '/role',
    { token: app.tokenFor(member), workspaceId: main._id, method: 'PATCH', body: { role: 'admin' } });
  assert.equal(promote.status, 200);
  await confirm(a, 'Approve', 'Handover complete');
  await a.see('Removed members (1)');
  await b.wait('!document.querySelector("dialog") && !document.querySelector(".channel-item") && !document.querySelector(".protected-attachment")');
  pass('Approval clears active workspace and attachment UI');
  await b.click('.workspace-switcher');
  await b.button('My membership history');
  await b.see('Handover complete');
  await b.see('Leave request · approved');
  pass('Post-removal history without a workspace');
  await b.click('dialog [aria-label=Close]');
  await b.click('.workspace-switcher');
  await b.fill('.modal-form input', main.inviteCode);
  await b.button('Add workspace');
  await b.see('must authorize rejoining');
  await b.click('[aria-label=Close]');
  pass('Ordinary code rejoin denied');
  await a.button('Authorize rejoining');
  await a.see('Previous private conversations');
  await a.button('Back');
  await a.see('Removed members (1)');
  pass('Reauthorization confirmation can be dismissed');
  await confirm(a, 'Authorize rejoining', 'Welcome back');
  await a.see('Public workspace access restored.');
  await b.command('Page.bringToFront');
  await b.evaluate('window.dispatchEvent(new Event("focus"))');
  await b.see('Studio public note');
  await b.wait('document.querySelector(".protected-attachment img")?.naturalWidth === 1');
  assert.equal(await b.evaluate('document.querySelector(".sidebar").textContent.includes("Restricted team")'), false);
  pass('Public access and historical attachment restored without private group');
  await b.resize(1280);
  await b.click('[aria-label=Notifications]');
  await b.see('A workspace owner restored your membership');
  await b.button('My membership history');
  await b.see('Welcome back');
  pass('Account notification and personal history after reauthorization');
  await b.click('dialog [aria-label=Close]');
  await confirm(a, 'Remove member', 'End of assignment');
  await a.see('Member removed.');
  await b.wait('!document.querySelector(".channel-item")');
  await b.click('.workspace-switcher');
  await b.button('My membership history');
  await b.see('End of assignment');
  pass('Direct removal with reason and personal history');
  await app.MembershipDecision.insertMany(Array.from({ length: 51 }, () => ({
    userId: member._id, workspaceId: main._id, kind: 'leave', status: 'cancelled',
  })));
  await a.click('dialog [aria-label=Close]');
  await a.click('.workspace-switcher');
  await a.button('Workspace membership');
  await a.see('Removed members (1)');
  await a.see('First request');
  pass('Older decisions and blocked accounts across history pages');
  await a.click('dialog [aria-label=Close]');
  await a.click('.profile-chip');
  await a.click('.logout-button');
  await a.wait('document.querySelector(".auth-form") && !localStorage.getItem("relay_token")');
  pass('Sign out clears session');
}

for (const key of ['CLOUDINARY_CLOUD_NAME', 'CLOUDINARY_API_KEY', 'CLOUDINARY_API_SECRET']) process.env[key] = 'synthetic-browser';
const app = await startRelayHarness({ protectedAssets: true });
try {
  app.app.use(express.static('client/dist'));
  await withChrome((open) => exercise(app, open));
  console.log(checks, 'browser checks passed');
} finally {
  await app.stop();
}
