/* eslint-disable no-console */
const { Server } = require('socket.io');
const jwt = require('jsonwebtoken');
const { JWT_ACCESS_SECRET } = require('./environment');
const blogService = require('../services/blog.service');

let ioInstance = null;

function getBlogRoom(blogName) {
  return `blog:${String(blogName).trim()}`;
}

function getTripRoom(tripId) {
  return `trip:${String(tripId).trim()}`;
}

/**
 * Broadcasts an updated blog chat payload to connected clients.
 * Safe no-op if Socket.IO has not been initialized (e.g. unit tests).
 */
function emitBlogChatUpdate(blog) {
  if (!ioInstance || !blog) return;

  const payload = {
    name: blog.name,
    blogName: blog.name,
    chat: Array.isArray(blog.chat) ? blog.chat : [],
    blog,
    updatedAt: new Date().toISOString(),
  };

  ioInstance.emit('blog:chat:updated', payload);
}

/**
 * Broadcasts live bus seat state changes (LOCKED / AVAILABLE / BOOKED) to trip viewers.
 */
function emitBusSeatsUpdate(tripId, update) {
  if (!ioInstance || !tripId) return;

  const payload = {
    tripId: String(tripId),
    ...update,
    updatedAt: new Date().toISOString(),
  };

  ioInstance.to(getTripRoom(tripId)).emit('bus:seats:updated', payload);
}

/**
 * Initializes Socket.IO v4 server and configures blog chat sync events.
 */
function initSocket(httpServer, allowedOrigins = []) {
  ioInstance = new Server(httpServer, {
    cors: {
      origin: allowedOrigins,
      methods: ['GET', 'POST', 'PATCH', 'PUT', 'DELETE'],
      credentials: true,
    },
    transports: ['polling', 'websocket'],
  });

  // Soft JWT handshake middleware: attaches socket.user if a valid Bearer/auth token is supplied,
  // while still allowing guest readers on public blog pages when no token is provided.
  ioInstance.use((socket, next) => {
    const authHeader = socket.handshake.headers?.authorization;
    const bearerToken = authHeader && authHeader.startsWith('Bearer ')
      ? authHeader.split(' ')[1]
      : null;
    const token = socket.handshake.auth?.token || bearerToken;

    if (!token) {
      Object.assign(socket.data, { user: null });
      return next();
    }

    try {
      Object.assign(socket.data, { user: jwt.verify(token, JWT_ACCESS_SECRET) });
      return next();
    } catch (err) {
      return next(new Error('Invalid authentication token'));
    }
  });

  ioInstance.on('connection', (socket) => {
    console.log(`[Socket.IO] Client connected: ${socket.id}`);

    const handleJoinBlog = async (payload, ack) => {
      try {
        const blogName = typeof payload === 'string'
          ? payload
          : (payload?.blogName || payload?.name);

        if (!blogName) {
          if (typeof ack === 'function') {
            ack({ status: 'FAILURE', message: 'blogName is required' });
          }
          return;
        }

        const room = getBlogRoom(blogName);
        socket.join(room);

        if (typeof ack === 'function') {
          const blog = await blogService.getBlogByName(blogName);
          ack({
            status: 'SUCCESS',
            room,
            name: blogName,
            chat: blog?.chat || [],
          });
        }
      } catch (err) {
        if (typeof ack === 'function') {
          ack({ status: 'FAILURE', message: err.message });
        }
      }
    };

    const handleLeaveBlog = (payload) => {
      const blogName = typeof payload === 'string'
        ? payload
        : (payload?.blogName || payload?.name);
      if (blogName) {
        socket.leave(getBlogRoom(blogName));
      }
    };

    const handleSendChatMessage = async (payload, ack) => {
      try {
        const blogName = payload?.blogName || payload?.name;
        const msg = payload?.message || payload;

        if (!blogName || !msg?.text) {
          if (typeof ack === 'function') {
            ack({ status: 'FAILURE', message: 'blogName and message text are required' });
          }
          return;
        }

        const chatEntry = {
          text: String(msg.text),
          sender: msg.sender || socket.data?.user?.name || socket.data?.user?.id || 'Anonymous',
          timestamp: msg.timestamp || new Date().toISOString(),
          likes: typeof msg.likes === 'number' ? msg.likes : 0,
          isEdited: Boolean(msg.isEdited),
        };

        const updatedBlog = await blogService.appendChatMessage(blogName, chatEntry);
        if (!updatedBlog) {
          if (typeof ack === 'function') {
            ack({ status: 'NOT FOUND', message: `Blog '${blogName}' not found` });
          }
          return;
        }

        emitBlogChatUpdate(updatedBlog);

        if (typeof ack === 'function') {
          ack({
            status: 'SUCCESS',
            name: updatedBlog.name,
            chat: updatedBlog.chat,
            data: updatedBlog,
          });
        }
      } catch (err) {
        if (typeof ack === 'function') {
          ack({ status: 'FAILURE', message: err.message });
        }
      }
    };

    const handleSyncBlogChat = async (payload, ack) => {
      try {
        const blogName = payload?.blogName || payload?.name;
        const chat = payload?.chat;

        if (!blogName || !Array.isArray(chat)) {
          if (typeof ack === 'function') {
            ack({ status: 'FAILURE', message: 'blogName and chat array are required' });
          }
          return;
        }

        const updatedBlog = await blogService.syncChat(blogName, chat);
        if (!updatedBlog) {
          if (typeof ack === 'function') {
            ack({ status: 'NOT FOUND', message: `Blog '${blogName}' not found` });
          }
          return;
        }

        emitBlogChatUpdate(updatedBlog);

        if (typeof ack === 'function') {
          ack({
            status: 'SUCCESS',
            name: updatedBlog.name,
            chat: updatedBlog.chat,
            data: updatedBlog,
          });
        }
      } catch (err) {
        if (typeof ack === 'function') {
          ack({ status: 'FAILURE', message: err.message });
        }
      }
    };

    socket.on('blog:join', handleJoinBlog);
    socket.on('joinBlog', handleJoinBlog);

    socket.on('blog:leave', handleLeaveBlog);
    socket.on('leaveBlog', handleLeaveBlog);

    socket.on('blog:chat:send', handleSendChatMessage);
    socket.on('sendBlogMessage', handleSendChatMessage);

    socket.on('blog:chat:sync', handleSyncBlogChat);
    socket.on('syncBlogChat', handleSyncBlogChat);

    socket.on('blog:chat:typing', (payload) => {
      const blogName = payload?.blogName || payload?.name;
      if (!blogName) return;
      socket.broadcast.emit('blog:chat:typing', {
        blogName,
        sender: payload?.sender || socket.data?.user?.name || 'Someone',
        isTyping: Boolean(payload?.isTyping),
      });
    });

    // Live Bus Seat Map Room Subscriptions
    socket.on('bus:trip:join', (payload, ack) => {
      const tripId = typeof payload === 'string' ? payload : payload?.tripId;
      if (!tripId) {
        if (typeof ack === 'function') ack({ status: 'FAILURE', message: 'tripId is required' });
        return;
      }
      const room = getTripRoom(tripId);
      socket.join(room);
      if (typeof ack === 'function') {
        ack({ status: 'SUCCESS', room, tripId: String(tripId) });
      }
    });

    socket.on('bus:trip:leave', (payload) => {
      const tripId = typeof payload === 'string' ? payload : payload?.tripId;
      if (tripId) {
        socket.leave(getTripRoom(tripId));
      }
    });

    socket.on('disconnect', () => {
      console.log(`[Socket.IO] Client disconnected: ${socket.id}`);
    });
  });

  return ioInstance;
}

function getIO() {
  return ioInstance;
}

module.exports = {
  initSocket,
  getIO,
  emitBlogChatUpdate,
  emitBusSeatsUpdate,
  getBlogRoom,
  getTripRoom,
};
