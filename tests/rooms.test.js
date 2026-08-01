const request = require('supertest');
const { app } = require('../server');

describe('Rooms API Endpoints (/api/rooms)', () => {
  describe('GET /api/rooms', () => {
    it('should return 401 Unauthorized for unauthenticated request', async () => {
      const res = await request(app).get('/api/rooms');

      expect(res.statusCode).toBe(401);
      expect(res.body).toHaveProperty('error');
    });
  });

  describe('POST /api/rooms', () => {
    it('should return 401 Unauthorized when creating room without token', async () => {
      const res = await request(app)
        .post('/api/rooms')
        .send({ name: 'Test Room' });

      expect(res.statusCode).toBe(401);
    });
  });
});
