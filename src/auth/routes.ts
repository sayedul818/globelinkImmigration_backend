import { Router } from 'express';
import { z } from 'zod';
import type { AppConfig } from '../config/env.js';
import { AppError } from '../middleware/error-handler.js';
import { User } from '../models/user.js';
import { Lead } from '../models/crm.js';
import { RefreshToken } from '../models/refresh-token.js';
import { canAssignRole, canManageAccount } from '../hr/routes.js';
import { hashPassword, hashToken, refreshTokenExpiry, signAccessToken, signRefreshToken, verifyPassword, verifyRefreshToken } from './security.js';
import { requireAuth, requirePermission } from './middleware.js';
import { bearerToken, clerkEnabled, clerkIdentity } from './clerk.js';
import { randomBytes } from 'node:crypto';
import { rateLimit } from '../lib/rate-limit.js';

const credentialsSchema = z.object({ email: z.string().email(), password: z.string().min(8) });
const employeeSchema = credentialsSchema.extend({ firstName: z.string().min(1), lastName: z.string().min(1), role: z.string().min(1) });
const refreshCookie = 'globelink_refresh_token';

async function tokens(user: { _id: { toString(): string }; email: string; role: string }, config: AppConfig) {
  const claims = { sub: user._id.toString(), email: user.email, role: user.role };
  const refreshToken = signRefreshToken(claims, config);
  await RefreshToken.create({ tokenHash: hashToken(refreshToken), userId: user._id, expiresAt: refreshTokenExpiry(config) });
  return { accessToken: signAccessToken(claims, config), refreshToken };
}

export function createAuthRouter(config: AppConfig): Router {
  const router = Router();
  const cookieOptions = {
    httpOnly: true,
    secure: config.COOKIE_SECURE,
    sameSite: config.COOKIE_SAME_SITE,
    path: '/api/v1/auth',
  } as const;

  // Slows down password guessing: 10 attempts per IP every 15 minutes.
  const loginLimiter = rateLimit({ windowMs: 15 * 60_000, max: 10, message: 'Too many sign-in attempts. Please wait a few minutes and try again.' });

  const passwordSignInOff = () =>
    new AppError('Email and password sign-in is turned off. Use the sign-in page on the website.', 403);

  router.post('/login', loginLimiter, async (request, response, next) => {
    try {
      if (config.PASSWORD_SIGN_IN === 'off') throw passwordSignInOff();
      const input = credentialsSchema.parse(request.body);
      const user = await User.findOne({ email: input.email }).select('+passwordHash');
      if (!user || !user.isActive || !(await verifyPassword(user.passwordHash, input.password))) throw new AppError('Invalid email or password.', 401);
      const result = await tokens(user, config);
      response.cookie(refreshCookie, result.refreshToken, cookieOptions);
      response.json({ accessToken: result.accessToken, user: { id: user._id, email: user.email, firstName: user.firstName, lastName: user.lastName, role: user.role, mustChangePassword: Boolean(user.mustChangePassword) } });
    } catch (error) { next(error); }
  });

  /* ---------- Self-registration for the applicant portal ---------- */

  const registerLimiter = rateLimit({ windowMs: 15 * 60_000, max: 5, message: 'Too many sign-up attempts. Please wait a few minutes and try again.' });
  const registerSchema = z.object({
    firstName: z.string().trim().min(1, 'Enter your first name.').max(80),
    lastName: z.string().trim().min(1, 'Enter your last name.').max(80),
    email: z.string().trim().toLowerCase().email('Enter a valid email address.').max(200),
    phone: z.string().trim().min(6, 'Enter a valid phone number.').max(40),
    purpose: z.enum(['STUDY', 'JOB', 'BOTH']),
    password: z.string().min(8, 'Use at least 8 characters for your password.').max(200),
    consent: z.literal(true, { error: 'Please agree to the privacy policy.' }),
    website: z.string().optional(),
  });

  // New accounts start empty: a student file is only attached when staff give portal access
  // (which issues a new password), so registering with someone else's email reveals nothing.
  router.post('/register', registerLimiter, async (request, response, next) => {
    try {
      if (config.PASSWORD_SIGN_IN === 'off') throw passwordSignInOff();
      if (typeof request.body?.website === 'string' && request.body.website.length > 0) {
        response.status(202).json({ received: true });
        return;
      }
      const parsed = registerSchema.safeParse(request.body);
      if (!parsed.success) throw new AppError(parsed.error.issues[0]?.message ?? 'Please check the form and try again.', 400);
      const input = parsed.data;
      if (await User.exists({ email: input.email })) {
        throw new AppError('An account with this email already exists. Sign in instead, or ask Globelink to reset your password.', 409);
      }
      const user = await User.create({
        email: input.email,
        passwordHash: await hashPassword(input.password),
        firstName: input.firstName,
        lastName: input.lastName,
        role: 'CUSTOMER',
        portalPurpose: input.purpose === 'JOB' ? 'JOB' : 'STUDY',
      });
      if (input.purpose !== 'JOB') {
        // Lets counsellors follow up and open a student file.
        await Lead.create({
          firstName: input.firstName,
          lastName: input.lastName,
          email: input.email,
          phone: input.phone,
          source: 'Portal registration',
          status: 'NEW',
          notes: 'Created an applicant portal account on the website. Give portal access from Students → Portal & Progress once their student file is set up.',
        }).catch((error: unknown) => console.error('Could not create lead for portal registration', error));
      }
      const result = await tokens(user, config);
      response.cookie(refreshCookie, result.refreshToken, cookieOptions);
      response.status(201).json({
        accessToken: result.accessToken,
        user: { id: user._id, email: user.email, firstName: user.firstName, lastName: user.lastName, role: user.role, mustChangePassword: false },
      });
    } catch (error) { next(error); }
  });

  /* ---------- Clerk sign-in (staff, students and job applicants) ---------- */

  const clerkSignupSchema = z.object({
    purpose: z.enum(['STUDY', 'JOB', 'BOTH']).optional(),
    phone: z.string().trim().min(6).max(40).regex(/^[+\d][\d\s()-]*$/).optional(),
  });
  const clerkLimiter = rateLimit({ windowMs: 15 * 60_000, max: 30, message: 'Too many sign-in attempts. Please wait a few minutes and try again.' });

  // The browser sends its Clerk session token; we answer with a Globelink session.
  // Existing accounts are matched by verified email, so staff keep their roles.
  // Anyone else becomes an applicant-portal account, like signing up on the website.
  router.post('/clerk', clerkLimiter, async (request, response, next) => {
    try {
      if (!clerkEnabled(config)) throw new AppError('Clerk sign-in is not set up on the server yet.', 503);
      const token = bearerToken(request.get('authorization'));
      if (!token) throw new AppError('Sign in first.', 401);
      // Sent by the create-account page: what the person is here for, and their phone.
      const signup = clerkSignupSchema.safeParse(request.body ?? {});
      const purpose = signup.success ? signup.data.purpose : undefined;
      const phone = signup.success ? signup.data.phone : undefined;
      const identity = await clerkIdentity(token, config);

      let user = await User.findOne({ email: identity.email });
      let created = false;
      if (user && !user.isActive) throw new AppError('This account has been deactivated. Please contact Globelink.', 403);
      if (user) {
        // Picked Student or Job application on the create-account page with an email that
        // already has an applicant account: that choice decides their portal from now on.
        const chosen = purpose === 'JOB' ? 'JOB' : purpose ? 'STUDY' : undefined;
        const switchPortal = Boolean(chosen && user.role === 'CUSTOMER' && user.portalPurpose !== chosen);
        if (switchPortal && chosen) user.portalPurpose = chosen;
        // Clerk now handles their password, so a temporary one no longer needs changing.
        if (switchPortal || user.clerkUserId !== identity.clerkUserId || user.mustChangePassword) {
          user.clerkUserId = identity.clerkUserId;
          user.mustChangePassword = false;
          await user.save();
        }
      } else {
        const fallbackName = identity.email.split('@')[0]!.replace(/[._-]+/g, ' ').trim();
        user = await User.create({
          email: identity.email,
          // Never used: Clerk checks who they are. Random so it cannot be guessed.
          passwordHash: await hashPassword(randomBytes(32).toString('base64url')),
          firstName: identity.firstName || fallbackName || 'Applicant',
          lastName: identity.lastName,
          role: 'CUSTOMER',
          clerkUserId: identity.clerkUserId,
          // Google sign-ups and anyone who did not pick get the student portal.
          portalPurpose: purpose === 'JOB' ? 'JOB' : 'STUDY',
        });
        created = true;
        // Students (and "not sure yet") become a lead for the counsellors; job seekers do not.
        if (purpose !== 'JOB') {
          await Lead.create({
            firstName: user.firstName,
            lastName: user.lastName ?? '',
            email: user.email,
            ...(phone ? { phone } : {}),
            source: 'Portal registration',
            status: 'NEW',
            notes: 'Created an applicant portal account on the website. Give portal access from Students → Portal & Progress once their student file is set up.',
          }).catch((error: unknown) => console.error('Could not create lead for portal registration', error));
        }
      }

      const result = await tokens(user, config);
      response.cookie(refreshCookie, result.refreshToken, cookieOptions);
      response.status(created ? 201 : 200).json({
        accessToken: result.accessToken,
        user: { id: user._id, email: user.email, firstName: user.firstName, lastName: user.lastName, role: user.role, mustChangePassword: false },
        created,
      });
    } catch (error) { next(error); }
  });

  router.post('/refresh', async (request, response, next) => {
    try {
      const refreshToken = request.cookies[refreshCookie];
      if (!refreshToken) throw new AppError('Refresh authentication is required.', 401);
      const claims = verifyRefreshToken(refreshToken, config);
      const stored = await RefreshToken.findOne({ tokenHash: hashToken(refreshToken), revokedAt: { $exists: false } });
      if (!stored || stored.expiresAt <= new Date()) throw new AppError('The refresh token is invalid or expired.', 401);
      stored.revokedAt = new Date();
      await stored.save();
      const user = await User.findById(claims.sub);
      if (!user || !user.isActive) throw new AppError('User account was not found or is inactive.', 401);
      const result = await tokens(user, config);
      response.cookie(refreshCookie, result.refreshToken, cookieOptions);
      response.json({ accessToken: result.accessToken });
    } catch (error) { next(error instanceof AppError ? error : new AppError('The refresh token is invalid or expired.', 401)); }
  });

  router.post('/logout', async (request, response, next) => {
    try {
      const refreshToken = request.cookies[refreshCookie];
      if (refreshToken) await RefreshToken.updateOne({ tokenHash: hashToken(refreshToken) }, { $set: { revokedAt: new Date() } });
      response.clearCookie(refreshCookie, cookieOptions);
      response.status(204).send();
    } catch (error) { next(error); }
  });

  router.get('/me', requireAuth(config), async (request, response, next) => {
    try {
      const user = await User.findById(request.auth?.userId);
      if (!user || !user.isActive) throw new AppError('User account was not found or is inactive.', 401);
      response.json({ id: user._id, email: user.email, firstName: user.firstName, lastName: user.lastName, role: user.role, mustChangePassword: Boolean(user.mustChangePassword) });
    } catch (error) { next(error); }
  });

  const passwordChangeSchema = z.object({
    currentPassword: z.string().min(1),
    newPassword: z.string().min(8, 'Use at least 8 characters.').max(200),
  });
  const passwordLimiter = rateLimit({ windowMs: 15 * 60_000, max: 10, message: 'Too many attempts. Please wait a few minutes and try again.' });

  router.post('/change-password', passwordLimiter, requireAuth(config), async (request, response, next) => {
    try {
      const parsed = passwordChangeSchema.safeParse(request.body);
      if (!parsed.success) throw new AppError(parsed.error.issues[0]?.message ?? 'Check the passwords and try again.', 400);
      const user = await User.findById(request.auth!.userId).select('+passwordHash');
      if (!user || !user.isActive) throw new AppError('User account was not found or is inactive.', 401);
      if (!(await verifyPassword(user.passwordHash, parsed.data.currentPassword))) throw new AppError('Your current password is not correct.', 400);
      if (parsed.data.currentPassword === parsed.data.newPassword) throw new AppError('Choose a new password that is different from the current one.', 400);
      user.passwordHash = await hashPassword(parsed.data.newPassword);
      user.mustChangePassword = false;
      await user.save();
      response.status(204).end();
    } catch (error) { next(error); }
  });

  router.get('/employees', requireAuth(config), requirePermission('employee.read'), async (_request, response, next) => {
    try { response.json(await User.find().select('-passwordHash').sort({ createdAt: -1 })); } catch (error) { next(error); }
  });

  router.post('/employees', requireAuth(config), requirePermission('employee.create'), async (request, response, next) => {
    try {
      const input = employeeSchema.parse(request.body);
      if (!canAssignRole(request.auth!.role, input.role)) throw new AppError('You cannot give an account this role.', 403);
      if (await User.exists({ email: input.email.toLowerCase() })) throw new AppError('An account with this email already exists.', 409);
      const user = await User.create({ ...input, email: input.email.toLowerCase(), passwordHash: await hashPassword(input.password) });
      response.status(201).json({ id: user._id, email: user.email, firstName: user.firstName, lastName: user.lastName, role: user.role, isActive: user.isActive });
    } catch (error) { next(error); }
  });

  router.patch('/employees/:id', requireAuth(config), requirePermission('employee.update'), async (request, response, next) => {
    try {
      const input = employeeSchema.partial().omit({ password: true }).parse(request.body);
      const target = await User.findById(request.params['id']).select('role').lean();
      if (!target) throw new AppError('Employee was not found.', 404);
      if (!canManageAccount(request.auth!.role, target.role)) throw new AppError('Only the super admin can edit this account.', 403);
      if (input.role && input.role !== target.role && (String(request.params['id']) === request.auth!.userId || !canAssignRole(request.auth!.role, input.role))) {
        throw new AppError('You cannot give an account this role.', 403);
      }
      const user = await User.findByIdAndUpdate(request.params['id'], input, { new: true, runValidators: true }).select('-passwordHash');
      if (!user) throw new AppError('Employee was not found.', 404);
      response.json(user);
    } catch (error) { next(error); }
  });

  router.post('/employees/:id/deactivate', requireAuth(config), requirePermission('employee.deactivate'), async (request, response, next) => {
    try {
      const target = await User.findById(request.params['id']).select('role').lean();
      if (!target) throw new AppError('Employee was not found.', 404);
      if (!canManageAccount(request.auth!.role, target.role) || String(request.params['id']) === request.auth!.userId) {
        throw new AppError('You cannot deactivate this account.', 403);
      }
      const user = await User.findByIdAndUpdate(request.params['id'], { isActive: false, deactivatedAt: new Date() }, { new: true }).select('-passwordHash');
      if (!user) throw new AppError('Employee was not found.', 404);
      await RefreshToken.updateMany({ userId: user._id, revokedAt: { $exists: false } }, { $set: { revokedAt: new Date() } });
      response.json(user);
    } catch (error) { next(error); }
  });

  return router;
}
