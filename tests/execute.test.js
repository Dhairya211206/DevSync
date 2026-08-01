const request = require('supertest');
const { app } = require('../server');
const { generateAccessToken } = require('../utils/jwt');

describe('Code Execution API (/api/execute)', () => {
  let validToken;

  beforeAll(() => {
    validToken = generateAccessToken({
      id: '00000000-0000-0000-0000-000000000000',
      username: 'testrunner',
      email: 'runner@example.com',
    });
  });

  it('should return 401 Unauthorized without auth token', async () => {
    const res = await request(app)
      .post('/api/execute')
      .send({ code: 'console.log("hello")', language: 'javascript' });

    expect(res.statusCode).toBe(401);
  });

  it('should return 400 Bad Request when code is empty', async () => {
    const res = await request(app)
      .post('/api/execute')
      .set('Authorization', `Bearer ${validToken}`)
      .send({ code: '  ', language: 'javascript' });

    expect(res.statusCode).toBe(400);
    expect(res.body.error).toMatch(/Code is required/i);
  });

  it('should return 400 Bad Request for unsupported language', async () => {
    const res = await request(app)
      .post('/api/execute')
      .set('Authorization', `Bearer ${validToken}`)
      .send({ code: 'print("hi")', language: 'cobol' });

    expect(res.statusCode).toBe(400);
    expect(res.body.error).toMatch(/Unsupported language/i);
  });

  it('should execute simple JavaScript code successfully', async () => {
    const res = await request(app)
      .post('/api/execute')
      .set('Authorization', `Bearer ${validToken}`)
      .send({ code: 'console.log("devsync_test")', language: 'javascript' });

    expect(res.statusCode).toBe(200);
    expect(res.body).toHaveProperty('output');
    expect(res.body.output).toContain('devsync_test');
    expect(res.body).toHaveProperty('executionTime');
  }, 15000);
});
