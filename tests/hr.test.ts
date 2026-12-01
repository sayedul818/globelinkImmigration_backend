import request from 'supertest';
import { describe, expect, it } from 'vitest';
import { createApp } from '../src/app.js';
import { loadConfig } from '../src/config/env.js';
import { signAccessToken } from '../src/auth/security.js';
import { canAssignRole, canManageAccount, employeeInputSchema } from '../src/hr/routes.js';
import { hasPermission } from '../src/auth/middleware.js';

const tokenFor = (role: string) =>
  signAccessToken({ sub: '507f1f77bcf86cd799439011', email: `${role.toLowerCase()}@example.com`, role }, loadConfig());

describe('HR access', () => {
  it('needs a signed-in HR user for the dashboard and directory', async () => {
    expect((await request(createApp()).get('/api/v1/hr/overview')).status).toBe(401);
    for (const role of ['EDUCATION_COUNSELLOR', 'ACCOUNTANT', 'CUSTOMER']) {
      const overview = await request(createApp()).get('/api/v1/hr/overview').set('Authorization', `Bearer ${tokenFor(role)}`);
      expect(overview.status).toBe(403);
      const employees = await request(createApp()).get('/api/v1/hr/employees').set('Authorization', `Bearer ${tokenFor(role)}`);
      expect(employees.status).toBe(403);
    }
  });

  it('lets only HR leads and executive management add employees', async () => {
    for (const role of ['HR_EXECUTIVE', 'HR_INTERN', 'EDUCATION_MANAGER', 'FINANCE_HEAD']) {
      const response = await request(createApp())
        .post('/api/v1/hr/employees')
        .set('Authorization', `Bearer ${tokenFor(role)}`)
        .send({ firstName: 'A', lastName: 'B', email: 'a@example.com', role: 'ACCOUNTANT' });
      expect(response.status).toBe(403);
    }
  });

  it('stops an HR manager from creating top-level accounts before touching the database', async () => {
    for (const role of ['SUPER_ADMIN', 'CEO', 'MANAGING_DIRECTOR', 'HR_MANAGER', 'CUSTOMER', 'NOT_A_ROLE']) {
      const response = await request(createApp())
        .post('/api/v1/hr/employees')
        .set('Authorization', `Bearer ${tokenFor('HR_MANAGER')}`)
        .send({ firstName: 'A', lastName: 'B', email: 'a@example.com', role });
      expect(response.status).toBe(403);
    }
  });

  it('also guards the older employee endpoint', async () => {
    const response = await request(createApp())
      .post('/api/v1/auth/employees')
      .set('Authorization', `Bearer ${tokenFor('HR_MANAGER')}`)
      .send({ firstName: 'A', lastName: 'B', email: 'a@example.com', password: 'longpassword1', role: 'SUPER_ADMIN' });
    expect(response.status).toBe(403);
  });
});

describe('HR role rules', () => {
  it('only the super admin assigns protected roles', () => {
    expect(canAssignRole('SUPER_ADMIN', 'HR_MANAGER')).toBe(true);
    expect(canAssignRole('SUPER_ADMIN', 'CEO')).toBe(true);
    expect(canAssignRole('HR_MANAGER', 'EDUCATION_COUNSELLOR')).toBe(true);
    expect(canAssignRole('HR_MANAGER', 'SUPER_ADMIN')).toBe(false);
    expect(canAssignRole('HR_MANAGER', 'HR_MANAGER')).toBe(false);
    expect(canAssignRole('SUPER_ADMIN', 'CUSTOMER')).toBe(false);
    expect(canAssignRole('SUPER_ADMIN', 'NOT_A_ROLE')).toBe(false);
  });

  it('only the super admin manages protected accounts; nobody manages portal accounts here', () => {
    expect(canManageAccount('HR_MANAGER', 'VISA_OFFICER')).toBe(true);
    expect(canManageAccount('HR_MANAGER', 'CEO')).toBe(false);
    expect(canManageAccount('SUPER_ADMIN', 'CEO')).toBe(true);
    expect(canManageAccount('SUPER_ADMIN', 'CUSTOMER')).toBe(false);
  });

  it('accepts an employee with an HR record and empty optional fields', () => {
    const parsed = employeeInputSchema.parse({
      firstName: 'Nadia',
      lastName: 'Karim',
      email: 'NADIA@EXAMPLE.COM',
      role: 'ACCOUNTANT',
      password: '',
      hrProfile: { designation: 'Accountant', joiningDate: '2026-02-20', employmentType: '', salary: '' },
    });
    expect(parsed.email).toBe('nadia@example.com');
    expect(parsed.password).toBeUndefined();
    expect(parsed.hrProfile.joiningDate?.toISOString()).toBe('2026-02-20T00:00:00.000Z');
    expect(parsed.hrProfile.employmentType).toBeUndefined();
    expect(employeeInputSchema.parse({ firstName: 'A', lastName: 'B', email: 'a@example.com', role: 'ACCOUNTANT' }).hrProfile).toBeDefined();
  });
});

describe('department roles', () => {
  const allow = async (role: string, path: string) =>
    (await request(createApp()).get(path).set('Authorization', `Bearer ${tokenFor(role)}`)).status !== 403;

  it('give each department its own modules', async () => {
    expect(hasPermission('HR_EXECUTIVE', 'hr.dashboard')).toBe(true);
    expect(hasPermission('HR_EXECUTIVE', 'employee.create')).toBe(false);
    expect(hasPermission('MARKETING_EXECUTIVE', 'outreach.manage')).toBe(true);
    expect(hasPermission('MARKETING_MANAGER', 'content.manage')).toBe(true);
    expect(hasPermission('FINANCE_HEAD', 'payment.refund')).toBe(true);
    expect(hasPermission('ACCOUNTANT', 'payment.refund')).toBe(false);
    // Denied requests stop before touching the database.
    expect(await allow('HR_INTERN', '/api/v1/hr-letters')).toBe(false);
    expect(await allow('MARKETING_INTERN', '/api/v1/outreach/emails')).toBe(false);
    expect(await allow('FINANCE_INTERN', '/api/v1/hr/overview')).toBe(false);
    expect(await allow('CREATIVE_STAFF', '/api/v1/crm/leads')).toBe(false);
  });

  it('let HR give department roles but not top roles', () => {
    for (const role of ['MARKETING_EXECUTIVE', 'HR_EXECUTIVE', 'CREATIVE_HEAD', 'FINANCE_HEAD', 'FINANCE_INTERN']) expect(canAssignRole('HR_MANAGER', role)).toBe(true);
    expect(canAssignRole('HR_MANAGER', 'HR_MANAGER')).toBe(false);
  });
});

describe('executive management', () => {
  it('lets the CEO and MD see every department but not manage roles', () => {
    for (const role of ['CEO', 'MANAGING_DIRECTOR']) {
      for (const permission of ['lead.read', 'content.manage', 'outreach.manage', 'student.read', 'visa.read', 'invoice.read', 'employee.create', 'hr.idcards']) {
        expect(hasPermission(role, permission)).toBe(true);
      }
      expect(hasPermission(role, 'role.manage')).toBe(false);
      expect(canAssignRole(role, 'SUPER_ADMIN')).toBe(false);
    }
  });
});

describe('deleting employees', () => {
  it('is only for HR heads and executive management, before any database work', async () => {
    const url = '/api/v1/hr/employees/507f1f77bcf86cd799439012';
    expect((await request(createApp()).delete(url)).status).toBe(401);
    for (const role of ['HR_EXECUTIVE', 'HR_INTERN', 'EDUCATION_MANAGER', 'ACCOUNTANT']) {
      expect((await request(createApp()).delete(url).set('Authorization', `Bearer ${tokenFor(role)}`)).status).toBe(403);
    }
    expect((await request(createApp()).delete('/api/v1/hr/employees/not-an-id').set('Authorization', `Bearer ${tokenFor('HR_MANAGER')}`)).status).toBe(400);
  });
});
