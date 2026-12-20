/* eslint-disable linebreak-style, no-console */
const http = require('http');
const express = require('express');
require('./db/data');
const cors = require('cors');
const { initSocket } = require('./config/socket');
// API Routes
const userAPI = require('./controllers/user.controller').router;
const jwtapi = require('./controllers/auth.controller').router;
const adminAPI = require('./controllers/admin.controller').router;
const airportAPI = require('./controllers/airport.controller').router;
const priceAPI = require('./controllers/price.controller').router;
const blogAPI = require('./controllers/blog.controller').router;
const countriesAPI = require('./controllers/country.controller').router;
const bookingAPI = require('./controllers/booking.controller').router;
const carAPI = require('./controllers/car.controller').router;
const healthAPI = require('./controllers/health.controller').router;
const stockAPI = require('./controllers/stock.controller').router;
// const otpAPI = require('./controllers/otp.controller').router;
// const flightStatus = require('./router/flightStatus');
const app = express();
const port = process.env.PORT || 5000;
const allowedOrigins = [
  'http://localhost:3000',
  'https://deck-api-g59h.onrender.com',
  'https://deck-ui.onrender.com',
];

// Apply middleware BEFORE routes
app.use(express.json());
app.use(
  cors({
    origin: allowedOrigins,
  }),
);

const routes = [
  userAPI,
  jwtapi,
  adminAPI,
  airportAPI,
  priceAPI,
  blogAPI,
  countriesAPI,
  bookingAPI,
  carAPI,
  healthAPI,
  stockAPI,
  // otpAPI,
];

routes.forEach((route) => app.use(route));
// app.use(flightStatus);
const server = http.createServer(app);
initSocket(server, allowedOrigins);

server.listen(port, () => {
  console.warn(`we are listening from port ${port}`);
});

module.exports = app;
