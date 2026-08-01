const request = require('supertest');
const { app } = require('../server');

describe('Auth API Endpoints (/api/auth)', () => {
  describe('POST /api/auth/register', () => {
    it('should fail registration when missing required fields', async () => {
      const res = await request(app)
        .post('/api/auth/register')
        .send({ username: 'testuser' }); // missing email and password

      expect(res.statusCode).toBe(400);
      expect(res.body).toHaveProperty('error');
    });

    it('should reject passwords shorter than 6 characters', async () => {
      const res = await request(app)
        .post('/api/auth/register')
        .send({ username: 'shortpass', email: 'short@example.com', password: '123' });

      expect(res.statusCode).toBe(400);
      expect(res.body.error).toMatch(/at least 6 characters/i);
    });
  });

  describe('POST /api/auth/login', () => {
    it('should fail login when missing credentials', async () => {
      const res = await request(app)
        .post('/api/auth/login')
        .send({});

      expect(res.statusCode).toBe(400);
      expect(res.body).toHaveProperty('error');
    });
  });

  describe('POST /api/auth/refresh', () => {
    it('should return 400 if refreshToken is not provided', async () => {
      const res = await request(app)
        .post('/api/auth/refresh')
        .send({});

      expect(res.statusCode).toBe(400);
      expect(res.body.error).toMatch(/Refresh token required/i);
    });
  });

  describe('GET /api/auth/me', () => {
    it('should return 401 Unauthorized without token', async () => {
      const res = await request(app).get('/api/auth/me');

      expect(res.statusCode).toBe(401);
      expect(res.body).toHaveProperty('error');
    });
  });
});
