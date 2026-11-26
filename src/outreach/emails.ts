/* =====================================================================
   Partnership email templates. Filled only from stored data: numbers such
   as the expected student volume appear only when staff entered them.
   ===================================================================== */

export const COMPANY_PROFILE = {
  name: 'Globelink Immigration',
  description: 'a study abroad and travel agency based in Dhaka, Bangladesh',
  services: 'study abroad counselling, admission support and student visa guidance',
  address: '69/K, K.K. Bhaban, Level-5, Green Road, Panthapath, Dhaka, Bangladesh',
  phones: '+880 1338-338888, +880 1811-442200',
  email: 'info@globelinkimmigration.com',
  website: 'https://globelinkimmigration.com',
};

export interface EmailContext {
  universityName: string;
  location?: string | undefined;
  contactName?: string | undefined;
  requestedPartnership?: string | undefined;
  expectedStudentVolume?: number | undefined;
  senderName: string;
  previousEmailDate?: Date | undefined;
}

export const FOLLOW_UP_DAYS = 7;

export function addDays(date: Date, days: number): Date {
  return new Date(date.getTime() + days * 86_400_000);
}

const formatDate = (date: Date) => date.toLocaleDateString('en-GB', { day: '2-digit', month: 'short', year: 'numeric', timeZone: 'Asia/Dhaka' });

function greeting(context: EmailContext): string {
  return context.contactName?.trim() ? `Dear ${context.contactName.trim()},` : `Dear ${context.universityName} International Office team,`;
}

function signature(senderName: string): string {
  return [
    'Kind regards,',
    senderName,
    COMPANY_PROFILE.name,
    `Office: ${COMPANY_PROFILE.address}`,
    `Phone: ${COMPANY_PROFILE.phones}`,
    `Email: ${COMPANY_PROFILE.email}`,
    `Website: ${COMPANY_PROFILE.website}`,
  ].join('\n');
}

/** First partnership email. */
export function partnershipEmail(context: EmailContext): { subject: string; body: string } {
  const where = context.location ? ` (${context.location})` : '';
  const paragraphs = [
    greeting(context),
    `I am writing from ${COMPANY_PROFILE.name}, ${COMPANY_PROFILE.description}. We support Bangladeshi students with ${COMPANY_PROFILE.services}.`,
    `We would like to explore a recruitment partnership with ${context.universityName}${where}${context.requestedPartnership?.trim() ? `, specifically ${context.requestedPartnership.trim()}` : ''}.`,
  ];
  if (context.expectedStudentVolume) {
    paragraphs.push(`Based on our current enquiries, we expect to refer around ${context.expectedStudentVolume} students per year to your university.`);
  }
  paragraphs.push(
    [
      'Could you please share:',
      '1. Your process and requirements for appointing recruitment partners in Bangladesh',
      '2. The agent agreement and commission structure',
      '3. Upcoming intakes and application deadlines for international students',
      '4. Scholarships available to Bangladeshi students',
      '5. Any partner training or marketing materials',
    ].join('\n'),
    'We would be glad to arrange a short call at a time that suits you.',
    signature(context.senderName),
  );
  return { subject: `Partnership Opportunity – ${COMPANY_PROFILE.name}, Bangladesh`, body: paragraphs.join('\n\n') };
}

/** Polite follow-up to an earlier partnership email. */
export function followUpEmail(context: EmailContext, followUpNumber: number): { subject: string; body: string } {
  const when = context.previousEmailDate ? ` on ${formatDate(context.previousEmailDate)}` : '';
  const body = [
    greeting(context),
    `I am following up on my email${when} about a recruitment partnership between ${COMPANY_PROFILE.name} and ${context.universityName}.`,
    followUpNumber > 1
      ? 'I understand your team is busy. If partnerships are handled by a different office, I would be grateful if you could point me to the right contact.'
      : 'We remain very interested in working with your university and would appreciate any information on your partner requirements and next steps.',
    'Thank you for your time.',
    signature(context.senderName),
  ].join('\n\n');
  return { subject: `Follow-up: Partnership Opportunity – ${COMPANY_PROFILE.name}, Bangladesh`, body };
}
