import Fastify, { FastifyRequest, FastifyReply } from 'fastify';
import fastifyWebsocket from '@fastify/websocket';
import fastifyCors from '@fastify/cors';
import { TelegramService, TelegramEvent } from './telegram';
import { getPort, getAuthToken, writePid, removePid, loadConfig } from './config';
import { getLoginHtml } from './login-page';

export async function createServer(telegram: TelegramService) {
  const app = Fastify({ logger: true, bodyLimit: 52_428_800 }); // 50MB for file uploads
  const port = getPort();
  const authToken = getAuthToken();

  // Enable CORS for browser access
  await app.register(fastifyCors, {
    origin: true, // Allow all origins for POC
    credentials: true,
  });

  await app.register(fastifyWebsocket);

  // Auth middleware
  if (authToken) {
    app.addHook('onRequest', async (request: FastifyRequest, reply: FastifyReply) => {
      const path = request.url;
      if (path === '/health' || path === '/login' || path.startsWith('/login/')) return;

      const header = request.headers.authorization;
      const token = header?.startsWith('Bearer ') ? header.slice(7) : null;
      if (token !== authToken) {
        reply.code(401).send({ error: 'Unauthorized' });
      }
    });
  }

  // Connection check middleware
  app.addHook('onRequest', async (request: FastifyRequest, reply: FastifyReply) => {
    const path = request.url;
    if (path === '/health' || path === '/login' || path.startsWith('/login/') || path === '/events') return;
    if (!telegram.isConnected()) {
      reply.code(503).send({ error: 'Telegram not connected', loginUrl: '/login' });
    }
  });

  // --- Health ---
  app.get('/health', async () => ({
    status: 'ok',
    connected: telegram.isConnected(),
    uptime: process.uptime(),
  }));

  // --- Login ---
  app.get('/login', async (_req: FastifyRequest, reply: FastifyReply) => {
    reply.type('text/html').send(getLoginHtml());
  });

  app.post<{ Body: { phone: string } }>('/login/phone', async (request) => {
    const { phone } = request.body;
    if (!phone) throw { statusCode: 400, message: 'phone required' };
    const result = await telegram.startLogin(phone);
    return { ok: true, phoneCodeHash: result.phoneCodeHash };
  });

  app.post<{ Body: { phone: string; code: string; phoneCodeHash: string } }>('/login/code', async (request) => {
    const { phone, code, phoneCodeHash } = request.body;
    if (!phone || !code || !phoneCodeHash) throw { statusCode: 400, message: 'phone, code, phoneCodeHash required' };
    try {
      await telegram.completeLogin(phone, code, phoneCodeHash);
      return { ok: true };
    } catch (err: unknown) {
      if (err instanceof Error && err.message === '2FA_REQUIRED') {
        return { ok: false, need2FA: true };
      }
      throw err;
    }
  });

  app.post<{ Body: { password: string } }>('/login/2fa', async (request) => {
    const { password } = request.body;
    if (!password) throw { statusCode: 400, message: 'password required' };
    await telegram.complete2FA(password);
    return { ok: true };
  });

  // --- Me ---
  app.get('/me', async () => {
    const me = await telegram.getMe();
    return {
      id: me.id?.toString(),
      firstName: me.firstName,
      lastName: me.lastName,
      username: me.username,
      phone: me.phone,
    };
  });

  // --- Dialogs ---
  app.get<{ Querystring: { limit?: string } }>('/dialogs', async (request) => {
    const limit = parseInt(request.query.limit || '100', 10);
    return telegram.getDialogs(Math.min(limit, 500));
  });

  app.get<{ Params: { dialogId: string } }>('/dialogs/:dialogId/info', async (request) => {
    return telegram.getDialogInfo(request.params.dialogId);
  });

  app.get<{ Params: { dialogId: string }; Querystring: { limit?: string; offsetId?: string } }>(
    '/dialogs/:dialogId/messages',
    async (request) => {
      const { dialogId } = request.params;
      const limit = parseInt(request.query.limit || '20', 10);
      const offsetId = request.query.offsetId ? parseInt(request.query.offsetId, 10) : undefined;
      return telegram.getMessages(dialogId, Math.min(limit, 100), offsetId);
    }
  );

  app.post<{ Params: { dialogId: string }; Body: { text: string; replyTo?: number } }>(
    '/dialogs/:dialogId/messages',
    async (request) => {
      const { dialogId } = request.params;
      const { text, replyTo } = request.body;
      if (!text) throw { statusCode: 400, message: 'text required' };
      return telegram.sendMessage(dialogId, text, replyTo);
    }
  );

  app.get<{ Params: { dialogId: string }; Querystring: { q: string; limit?: string } }>(
    '/dialogs/:dialogId/search',
    async (request) => {
      const { dialogId } = request.params;
      const { q, limit } = request.query;
      if (!q) throw { statusCode: 400, message: 'q required' };
      return telegram.searchMessages(dialogId, q, parseInt(limit || '20', 10));
    }
  );

  app.post<{ Params: { dialogId: string } }>('/dialogs/:dialogId/typing', async (request) => {
    await telegram.sendTyping(request.params.dialogId);
    return { ok: true };
  });

  // --- Messages ---
  app.post<{ Params: { messageId: string }; Body: { dialogId: string } }>(
    '/messages/:messageId/read',
    async (request) => {
      const { dialogId } = request.body;
      if (!dialogId) throw { statusCode: 400, message: 'dialogId required' };
      await telegram.markAsRead(dialogId, parseInt(request.params.messageId, 10));
      return { ok: true };
    }
  );

  app.post<{ Params: { messageId: string }; Body: { dialogId: string; emoji: string } }>(
    '/messages/:messageId/react',
    async (request) => {
      const { dialogId, emoji } = request.body;
      if (!dialogId || !emoji) throw { statusCode: 400, message: 'dialogId, emoji required' };
      await telegram.sendReaction(dialogId, parseInt(request.params.messageId, 10), emoji);
      return { ok: true };
    }
  );

  app.delete<{ Params: { messageId: string }; Body: { dialogId: string } }>(
    '/messages/:messageId',
    async (request) => {
      const { dialogId } = request.body;
      if (!dialogId) throw { statusCode: 400, message: 'dialogId required' };
      await telegram.deleteMessage(dialogId, parseInt(request.params.messageId, 10));
      return { ok: true };
    }
  );

  app.patch<{ Params: { messageId: string }; Body: { dialogId: string; text: string } }>(
    '/messages/:messageId',
    async (request) => {
      const { dialogId, text } = request.body;
      if (!dialogId || !text) throw { statusCode: 400, message: 'dialogId, text required' };
      await telegram.editMessage(dialogId, parseInt(request.params.messageId, 10), text);
      return { ok: true };
    }
  );

  // --- File Upload ---
  app.post<{ Params: { dialogId: string }; Body: { data: string; fileName: string; mimeType?: string; caption?: string } }>(
    '/dialogs/:dialogId/upload',
    async (request) => {
      const { dialogId } = request.params;
      const { data, fileName, mimeType, caption } = request.body;
      if (!data || !fileName) throw { statusCode: 400, message: 'data (base64) and fileName required' };
      const buffer = Buffer.from(data, 'base64');
      return telegram.sendFile(dialogId, buffer, fileName, mimeType, caption);
    }
  );

  // --- Voice Upload ---
  app.post<{ Params: { dialogId: string }; Body: { data: string; duration: number; waveform?: number[] } }>(
    '/dialogs/:dialogId/voice',
    async (request) => {
      const { dialogId } = request.params;
      const { data, duration, waveform } = request.body;
      if (!data) throw { statusCode: 400, message: 'data (base64) required' };
      const buffer = Buffer.from(data, 'base64');
      return telegram.sendVoice(dialogId, buffer, duration || 0, waveform);
    }
  );

  // --- Media ---
  app.get<{ Params: { messageId: string }; Querystring: { dialogId: string } }>(
    '/media/:messageId',
    async (request, reply) => {
      const { dialogId } = request.query;
      if (!dialogId) throw { statusCode: 400, message: 'dialogId query param required' };
      const result = await telegram.downloadMedia(parseInt(request.params.messageId, 10), dialogId);
      if (!result) { reply.code(404).send({ error: 'No media' }); return; }
      reply.type(result.mimeType).send(result.buffer);
    }
  );

  // --- Profile ---
  app.get<{ Params: { userId: string } }>('/profile/:userId', async (request) => {
    return telegram.getUserProfile(request.params.userId);
  });

  app.get<{ Params: { userId: string } }>('/profile/:userId/photo', async (request, reply) => {
    const result = await telegram.getProfilePhoto(request.params.userId);
    if (!result) { reply.code(404).send({ error: 'No photo' }); return; }
    reply.type(result.mimeType).send(result.buffer);
  });

  // --- WebSocket Events ---
  app.register(async function (fastify) {
    fastify.get('/events', { websocket: true }, (socket) => {
      const unsubscribe = telegram.onEvent((event: TelegramEvent) => {
        try {
          socket.send(JSON.stringify(event));
        } catch { /* client disconnected */ }
      });

      socket.on('close', () => unsubscribe());
      socket.on('error', () => unsubscribe());
    });
  });

  // --- Error handler ---
  app.setErrorHandler((error: any, _request, reply) => {
    const statusCode = error.statusCode || 500;
    reply.code(statusCode).send({
      error: error.message || 'Internal Server Error',
      statusCode,
    });
  });

  // --- Start ---
  writePid();

  const shutdown = async () => {
    app.log.info('Shutting down...');
    removePid();
    await telegram.disconnect();
    await app.close();
    process.exit(0);
  };

  process.on('SIGINT', shutdown);
  process.on('SIGTERM', shutdown);

  await app.listen({ port, host: '127.0.0.1' });
  return app;
}
