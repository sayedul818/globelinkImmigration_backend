import request from 'supertest';
import { describe, expect, it } from 'vitest';
import { createApp } from '../src/app.js';
import { loadConfig } from '../src/config/env.js';
import { signAccessToken } from '../src/auth/security.js';
import { startChatSchema, templateChoiceSchema } from '../src/inbox/routes.js';
import { MAX_REPLY_LENGTH, replyWindow } from '../src/meta/messaging.js';
import { META_SCOPES } from '../src/meta/service.js';
import {
  describeWhatsAppMessage,
  phoneFilter,
  renderTemplate,
  toSendableTemplate,
  toWhatsAppId,
  WHATSAPP_SCOPES,
  whatsappErrorMessage,
} from '../src/meta/whatsapp.js';

const tokenFor = (role: string) =>
  signAccessToken({ sub: '507f1f77bcf86cd799439011', email: `${role.toLowerCase()}@example.com`, role }, loadConfig());
const as = (role: string) => ({ Authorization: `Bearer ${tokenFor(role)}` });
const HOUR = 3600_000;

describe('WhatsApp reply window', () => {
  const now = Date.UTC(2026, 11, 4, 12);

  it('allows any reply within 24 hours of the person’s last message', () => {
    const window = replyWindow(new Date(now - 23 * HOUR), now, 'WHATSAPP');
    expect(window.mode).toBe('STANDARD');
    expect(window.closesAt?.getTime()).toBe(now + HOUR);
  });

  it('allows only approved templates after 24 hours, or to start a chat (no human-agent extension)', () => {
    expect(replyWindow(new Date(now - 25 * HOUR), now, 'WHATSAPP').mode).toBe('TEMPLATE');
    expect(replyWindow(new Date(now - 30 * 24 * HOUR), now, 'WHATSAPP').mode).toBe('TEMPLATE');
    expect(replyWindow(undefined, now, 'WHATSAPP').mode).toBe('TEMPLATE');
  });

  it('accepts WhatsApp’s 4,096-character messages and asks for the WhatsApp permissions', () => {
    expect(MAX_REPLY_LENGTH.WHATSAPP).toBe(4096);
    for (const scope of WHATSAPP_SCOPES) expect(META_SCOPES).toContain(scope);
  });
});

describe('WhatsApp numbers', () => {
  it('turns phone numbers into WhatsApp IDs', () => {
    expect(toWhatsAppId('+880 1712-345678')).toBe('8801712345678');
    expect(toWhatsAppId('01712345678')).toBe('8801712345678');
    expect(toWhatsAppId('008801712345678')).toBe('8801712345678');
    expect(toWhatsAppId('+44 7911 123456')).toBe('447911123456');
    expect(toWhatsAppId('8801712345678')).toBe('8801712345678');
  });

  it('refuses numbers it cannot place', () => {
    expect(toWhatsAppId('')).toBeNull();
    expect(toWhatsAppId(undefined)).toBeNull();
    expect(toWhatsAppId('029876543')).toBeNull(); // a local landline without a country code
    expect(toWhatsAppId('12345')).toBeNull();
  });

  it('matches a lead’s phone however it was typed', () => {
    const filter = phoneFilter('8801712345678')!;
    const pattern = filter['phone'] as RegExp;
    for (const typed of ['+8801712345678', '01712345678', '+880 1712-345678', '0171 234 5678']) expect(pattern.test(typed)).toBe(true);
    expect(pattern.test('+8801712345679')).toBe(false);
    expect(phoneFilter('1234')).toBeNull();
  });
});

describe('Incoming WhatsApp messages', () => {
  it('reads text, and notes when the person came from an ad', () => {
    expect(describeWhatsAppMessage({ type: 'text', text: { body: 'Hello' } })).toEqual({ text: 'Hello', attachments: [] });
    expect(describeWhatsAppMessage({ type: 'text', text: { body: 'Hi' }, referral: { headline: 'Study in Malaysia' } })?.context).toBe('Came from your ad: “Study in Malaysia”');
  });

  it('keeps photos, voice notes and documents as media to fetch through the API', () => {
    expect(describeWhatsAppMessage({ type: 'image', image: { id: 'M1', mime_type: 'image/jpeg', caption: 'My passport' } })).toEqual({
      text: 'My passport',
      attachments: [{ type: 'image', mediaId: 'M1', mimeType: 'image/jpeg' }],
    });
    expect(describeWhatsAppMessage({ type: 'audio', audio: { id: 'M2', mime_type: 'audio/ogg; codecs=opus', voice: true } })?.attachments[0]).toMatchObject({ type: 'audio', mediaId: 'M2' });
    expect(describeWhatsAppMessage({ type: 'document', document: { id: 'M3', filename: 'transcript.pdf', mime_type: 'application/pdf' } })?.attachments[0]).toMatchObject({ type: 'file', title: 'transcript.pdf' });
  });

  it('shows locations, shared contacts, button taps and reactions', () => {
    const place = describeWhatsAppMessage({ type: 'location', location: { latitude: 23.78, longitude: 90.41, name: 'Globelink office', address: 'Dhaka' } });
    expect(place?.text).toBe('Globelink office, Dhaka');
    expect(place?.attachments[0]?.url).toBe('https://www.google.com/maps?q=23.78,90.41');
    expect(describeWhatsAppMessage({ type: 'contacts', contacts: [{ name: { formatted_name: 'Rahim' }, phones: [{ phone: '+8801811111111' }] }] })?.text).toBe('Rahim +8801811111111');
    expect(describeWhatsAppMessage({ type: 'interactive', interactive: { type: 'button_reply', button_reply: { id: 'yes', title: 'Yes, call me' } } })).toMatchObject({ text: 'Yes, call me', context: 'Tapped a button' });
    expect(describeWhatsAppMessage({ type: 'button', button: { text: 'Stop promotions' } })?.context).toBe('Tapped a template button');
    expect(describeWhatsAppMessage({ type: 'reaction', reaction: { message_id: 'x', emoji: '👍' } })?.text).toBe('👍');
    expect(describeWhatsAppMessage({ type: 'reaction', reaction: { message_id: 'x', emoji: '' } })).toBeNull();
  });

  it('explains messages the inbox cannot show', () => {
    expect(describeWhatsAppMessage({ type: 'unsupported' })?.context).toMatch(/cannot show/);
  });
});

describe('WhatsApp templates', () => {
  const body = (text: string) => ({ type: 'BODY', text });

  it('keeps text templates and lists their values', () => {
    const template = toSendableTemplate({ name: 'follow_up', language: 'en', status: 'APPROVED', category: 'UTILITY', components: [{ type: 'HEADER', format: 'TEXT', text: 'Globelink' }, body('Hi {{1}}, your {{2}} file is ready.'), { type: 'FOOTER', text: 'Reply STOP to opt out' }, { type: 'BUTTONS', buttons: [{ type: 'QUICK_REPLY', text: 'Call me' }] }] });
    expect(template).toMatchObject({ name: 'follow_up', header: 'Globelink', params: ['1', '2'], named: false, buttons: ['Call me'] });
  });

  it('understands named values', () => {
    expect(toSendableTemplate({ name: 'hello', language: 'en_US', parameter_format: 'NAMED', components: [body('Hello {{first_name}}!')] })).toMatchObject({ params: ['first_name'], named: true });
  });

  it('leaves out templates the inbox cannot fill in', () => {
    expect(toSendableTemplate({ name: 'promo', language: 'en', components: [{ type: 'HEADER', format: 'IMAGE' }, body('New intake!')] })).toBeNull();
    expect(toSendableTemplate({ name: 'h', language: 'en', components: [{ type: 'HEADER', format: 'TEXT', text: 'Hi {{1}}' }, body('Text')] })).toBeNull();
    expect(toSendableTemplate({ name: 'link', language: 'en', components: [body('Pay here'), { type: 'BUTTONS', buttons: [{ type: 'URL', text: 'Pay', url: 'https://x.test/{{1}}' }] }] })).toBeNull();
    expect(toSendableTemplate({ name: 'otp', language: 'en', category: 'AUTHENTICATION', components: [body('{{1}} is your code')] })).toBeNull();
    expect(toSendableTemplate({ name: 'draft', language: 'en', status: 'PENDING', components: [body('Hi')] })).toBeNull();
    expect(toSendableTemplate({ name: 'cards', language: 'en', components: [body('Hi'), { type: 'CAROUSEL' }] })).toBeNull();
  });

  it('fills in values for the copy the team sees', () => {
    expect(renderTemplate('Hi {{1}}, see you on {{ 2 }}.', { '1': 'Saimon', '2': 'Sunday' })).toBe('Hi Saimon, see you on Sunday.');
    expect(renderTemplate('Hello {{first_name}}', {})).toBe('Hello {{first_name}}');
  });

  it('validates what the browser sends', () => {
    expect(templateChoiceSchema.safeParse({ name: 'follow_up', language: 'en', params: { '1': 'Saimon' } }).success).toBe(true);
    expect(templateChoiceSchema.safeParse({ name: '', language: 'en' }).success).toBe(false);
    expect(startChatSchema.safeParse({ leadId: '507f1f77bcf86cd799439011', template: { name: 'x', language: 'en' } }).success).toBe(true);
    expect(startChatSchema.safeParse({ leadId: 'nope', template: { name: 'x', language: 'en' } }).success).toBe(false);
    expect(startChatSchema.safeParse({ leadId: '507f1f77bcf86cd799439011', phoneNumberId: '../x', template: { name: 'x', language: 'en' } }).success).toBe(false);
  });

  it('explains common WhatsApp errors in plain words', () => {
    expect(whatsappErrorMessage({ code: 131047 })).toMatch(/24 hours/);
    expect(whatsappErrorMessage({ code: 131026 })).toMatch(/may not use WhatsApp/);
    expect(whatsappErrorMessage({ code: 1, message: 'Something odd' })).toBe('Something odd');
  });
});

describe('WhatsApp API access', () => {
  const app = createApp();

  it('needs a signed-in member of the lead team', async () => {
    expect((await request(app).get('/api/v1/inbox/whatsapp/templates')).status).toBe(401);
    expect((await request(app).post('/api/v1/inbox/whatsapp/start').set(as('HR_MANAGER')).send({})).status).toBe(403);
    expect((await request(app).get('/api/v1/inbox/messages/507f1f77bcf86cd799439033/media/0').set(as('ACCOUNTANT'))).status).toBe(403);
  });

  it('checks the request before anything else', async () => {
    const response = await request(app).post('/api/v1/inbox/whatsapp/start').set(as('EDUCATION_COUNSELLOR')).send({ leadId: 'x' });
    expect(response.status).toBe(400);
    const template = await request(app).post('/api/v1/inbox/conversations/507f1f77bcf86cd799439033/template').set(as('EDUCATION_COUNSELLOR')).send({ language: 'en' });
    expect(template.status).toBe(400);
    const media = await request(app).get('/api/v1/inbox/messages/not-an-id/media/0').set(as('EDUCATION_COUNSELLOR'));
    expect(media.status).toBe(404);
  });

  it('only lets integration managers switch numbers on', async () => {
    expect((await request(app).patch('/api/v1/meta/whatsapp/123456').set(as('EDUCATION_COUNSELLOR')).send({ inbox: true })).status).toBe(403);
  });
});
