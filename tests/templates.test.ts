import { describe, expect, it } from 'vitest';
import type { ContactWithCompany } from '../src/db.js';
import { renderEmailForContact, renderTemplateStrings } from '../src/email/templateEngine.js';
import type { AppConfig } from '../src/schemas/config.js';
import { validateContactImportBatch } from '../src/schemas/contactImport.js';

const baseSender: AppConfig['sender'] = {
  myName: "D'Angelo Rivera",
  myRole: 'Software Engineer',
  myLinkedIn: 'https://linkedin.com/in/dangelo',
  myGithub: null,
  myPortfolio: null,
  resumeUrl: 'https://example.dev/resume.pdf?v=1&src=ref',
  resumeAttachmentPath: null,
  summaryLine: "I've built backend APIs in TypeScript & Go.",
};

const baseContact: ContactWithCompany = {
  id: 1,
  company_id: 1,
  full_name: 'Priya Sharma',
  first_name: 'Priya',
  email: 'priya@stripe.com',
  contact_title: 'Staff Engineer',
  linkedin_url: null,
  timezone: 'America/New_York',
  source: 'test.json',
  target_role: 'Backend Engineer',
  job_url: 'https://stripe.com/jobs/listing/12345?gh_jid=99&ref=web',
  note: "Loved your team's post on idempotent APIs & retries.",
  template_name: 'referral-default',
  resume_version: null,
  priority: 0,
  status: 'new',
  outcome: 'none',
  do_not_contact: 0,
  snooze_until: null,
  last_contacted_at: null,
  created_at: '2026-11-29T00:00:00.000Z',
  updated_at: '2026-11-29T00:00:00.000Z',
  company_name: 'Stripe',
  company_status: 'active',
  company_domain: 'stripe.com',
  company_max_active: 2,
  company_cooldown_days: 7,
};

describe('Handlebars template validation and plain-text safety', () => {
  it('renders referral-default without HTML escaping apostrophes or ampersands', () => {
    const rendered = renderEmailForContact('referral-default', baseContact, baseSender, {
      templatesDir: './templates',
    });

    expect(rendered.subject).toBe('Quick referral question — Backend Engineer at Stripe');
    expect(rendered.bodyText).toContain("Loved your team's post on idempotent APIs & retries.");
    expect(rendered.bodyText).toContain('https://stripe.com/jobs/listing/12345?gh_jid=99&ref=web');
    expect(rendered.bodyText).toContain('https://example.dev/resume.pdf?v=1&src=ref');
    expect(rendered.bodyText).not.toContain('&amp;');
    expect(rendered.bodyText).not.toContain('&#x27;');
    expect(rendered.bodyText).not.toContain('GitHub:');
  });

  it('throws on unknown variables via Handlebars strict mode', () => {
    expect(() =>
      renderTemplateStrings('Hi {{firstName}}', 'Missing {{doesNotExist}}', {
        firstName: 'Priya',
      })
    ).toThrow();
  });

  it('refuses to render when required note is blank', () => {
    const emptyNoteContact: ContactWithCompany = { ...baseContact, note: '   ' };
    expect(() =>
      renderEmailForContact('referral-default', emptyNoteContact, baseSender, {
        templatesDir: './templates',
      })
    ).toThrow(/note/i);
  });

  it('rejects contacts missing required note or jobUrl on import', () => {
    const res = validateContactImportBatch([
      {
        company: 'Stripe',
        name: 'Dr. Priya Sharma',
        email: 'PRIYA@stripe.com',
        role: 'Backend Engineer',
        jobUrl: 'https://stripe.com/jobs/1',
        note: '',
      },
      {
        company: 'Stripe',
        name: 'Alex Chen',
        email: 'alex@stripe.com',
        role: 'Backend Engineer',
        note: 'Great post on distributed tracing.',
      },
    ]);

    expect(res.validItems).toHaveLength(0);
    expect(res.errors).toHaveLength(2);
  });
});
