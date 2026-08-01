const request = require('supertest');
const { app } = require('../server');

describe('Health Check API (/api/health)', () => {
  it('should return 200 OK or 503 Service Unavailable with rich operational metrics', async () => {
    const res = await request(app).get('/api/health');

    expect([200, 503]).toContain(res.statusCode);
    expect(res.body).toHaveProperty('uptime');
    expect(res.body).toHaveProperty('db');
    expect(res.body).toHaveProperty('redis');

    if (res.statusCode === 200) {
      expect(res.body.status).toBe('ok');
      expect(res.body.realtime).toHaveProperty('activeRooms');
      expect(res.body.realtime).toHaveProperty('onlineUsers');
    } else {
      expect(res.body.status).toBe('error');
    }
  });
});
