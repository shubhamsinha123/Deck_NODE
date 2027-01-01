/* eslint-disable class-methods-use-this */
const crypto = require('crypto');
const BusTicket = require('../models/BusTicket');
const BusBooking = require('../models/BusBooking');
const SeatAllocation = require('../models/SeatAllocation');
const PaymentTransaction = require('../models/PaymentTransaction');
const { emitBusSeatsUpdate } = require('../config/socket');
const { buildPaymentSnapshot } = require('../utils/paymentDetails');
const AppError = require('../exceptions/AppError');
const { JWT_ACCESS_SECRET } = require('../config/environment');

function getQrSecret() {
  return process.env.QR_SIGNING_SECRET || JWT_ACCESS_SECRET;
}

class BusTicketService {
  signQrPayload(payloadString) {
    return crypto
      .createHmac('sha256', getQrSecret())
      .update(payloadString)
      .digest('hex');
  }

  /**
   * Builds and stores a tamper-evident digital BusTicket on payment confirmation.
   */
  async issueTicket({
    booking,
    trip,
    paymentTx = null,
    session = null,
  }) {
    const qrObj = {
      pnr: booking.pnr,
      tripCode: trip.tripCode,
      travelDate: trip.travelDate,
      seats: booking.passengers.map((p) => p.seatNumber),
    };
    const qrPayload = JSON.stringify(qrObj);
    const qrSignature = this.signQrPayload(qrPayload);

    const paymentSnapshot = buildPaymentSnapshot(
      paymentTx,
      booking.fareBreakdown?.currency || 'INR',
    );

    const ticketData = {
      pnr: booking.pnr,
      bookingId: booking._id,
      tripId: trip._id,
      userId: booking.userId,
      operatorName: trip.operatorId?.name || 'Bus Operator',
      busName: trip.busId?.busName || 'Express Coach',
      busType: trip.busId?.busType || 'AC_SLEEPER',
      registrationNo: trip.busId?.registrationNo || 'N/A',
      fromCity: booking.fromCity,
      toCity: booking.toCity,
      travelDate: trip.travelDate,
      departureTime: trip.departureTime,
      arrivalTime: trip.arrivalTime,
      boardingPoint: booking.boardingPoint,
      droppingPoint: booking.droppingPoint,
      passengers: booking.passengers,
      totalAmount: booking.fareBreakdown.totalAmount,
      payment: paymentSnapshot,
      qrPayload,
      qrSignature,
      status: 'VALID',
      issuedAt: new Date(),
    };

    const opts = session ? { session } : {};
    const [ticket] = await BusTicket.create([ticketData], opts);
    return ticket;
  }

  async getTicketByPnr(pnr, userId, isAdmin = false) {
    const ticket = await BusTicket.findOne({ pnr: String(pnr).toUpperCase().trim() });
    if (!ticket) {
      throw new AppError(`Ticket '${pnr}' not found`, 404);
    }
    if (!isAdmin && ticket.userId !== String(userId)) {
      throw new AppError('You are not authorized to view this ticket', 403);
    }
    return ticket;
  }

  /**
   * Deletes a ticket by PNR and cleans up its linked booking, payment transactions,
   * and permanent seat allocations so released seats become bookable again.
   */
  async deleteTicketByPnr(pnr, userId, isAdmin = false) {
    const normalizedPnr = String(pnr || '').toUpperCase().trim();
    if (!normalizedPnr) {
      throw new AppError('PNR is required', 400);
    }

    const ticket = await BusTicket.findOne({ pnr: normalizedPnr });
    if (!ticket) {
      throw new AppError(`Ticket '${pnr}' not found`, 404);
    }
    if (!isAdmin && ticket.userId !== String(userId)) {
      throw new AppError('You are not authorized to delete this ticket', 403);
    }

    const booking = ticket.bookingId
      ? await BusBooking.findById(ticket.bookingId)
      : null;

    const allocResult = ticket.bookingId
      ? await SeatAllocation.deleteMany({ bookingId: ticket.bookingId })
      : { deletedCount: 0 };

    if (ticket.bookingId) {
      await PaymentTransaction.deleteMany({ bookingId: ticket.bookingId });
      await BusBooking.deleteOne({ _id: ticket.bookingId });
    }

    await BusTicket.deleteOne({ _id: ticket._id });

    const releasedSeats = (ticket.passengers || []).map((p) => p.seatNumber);
    if (allocResult?.deletedCount > 0 && releasedSeats.length > 0) {
      emitBusSeatsUpdate(ticket.tripId, {
        seats: releasedSeats,
        status: 'AVAILABLE',
        fromStopIdx: booking?.fromStopIdx,
        toStopIdx: booking?.toStopIdx,
      });
    }

    return {
      pnr: ticket.pnr,
      deletedTicketId: ticket._id,
      deletedBookingId: ticket.bookingId || null,
      releasedSeats,
      allocationsRemoved: allocResult?.deletedCount || 0,
    };
  }

  /**
   * Conductor / Admin verification of ticket QR signature and passenger boarding status.
   */
  async verifyAndBoardTicket({ pnr, qrPayload, qrSignature }) {
    const lookupPnr = pnr || (() => {
      try {
        return JSON.parse(qrPayload || '{}').pnr;
      } catch {
        return null;
      }
    })();

    if (!lookupPnr || !qrSignature) {
      throw new AppError('pnr/qrPayload and qrSignature are required for verification', 400);
    }

    const ticket = await BusTicket.findOne({ pnr: String(lookupPnr).toUpperCase().trim() });
    if (!ticket) {
      throw new AppError('Invalid ticket: PNR not found', 404);
    }

    const expectedSig = this.signQrPayload(ticket.qrPayload);
    if (expectedSig !== qrSignature || ticket.qrSignature !== qrSignature) {
      throw new AppError('Ticket signature verification failed (possible tampering)', 400);
    }

    if (ticket.status === 'CANCELLED') {
      throw new AppError('This ticket has been cancelled and is no longer valid for travel', 400);
    }

    const alreadyBoarded = ticket.status === 'BOARDED';
    if (!alreadyBoarded) {
      ticket.status = 'BOARDED';
      ticket.boardedAt = new Date();
      await ticket.save();
    }

    return {
      verified: true,
      alreadyBoarded,
      ticket,
    };
  }

  /**
   * Generates a deterministic inline SVG grid pattern representing the signed ticket token
   * so printable tickets work offline with zero external image dependencies.
   */
  buildQrMatrixSvg(signatureHex) {
    const size = 21;
    const cell = 5;
    const hashBytes = Buffer.from(signatureHex.padEnd(64, '0'), 'hex');
    const rects = [];

    const drawFinder = (ox, oy) => {
      for (let y = 0; y < 7; y += 1) {
        for (let x = 0; x < 7; x += 1) {
          const isBorder = x === 0 || y === 0 || x === 6 || y === 6;
          const isCenter = x >= 2 && x <= 4 && y >= 2 && y <= 4;
          if (isBorder || isCenter) {
            rects.push(`<rect x="${(ox + x) * cell}" y="${(oy + y) * cell}" width="${cell}" height="${cell}" fill="#0f172a"/>`);
          }
        }
      }
    };

    drawFinder(0, 0);
    drawFinder(size - 7, 0);
    drawFinder(0, size - 7);

    let bitIdx = 0;
    for (let y = 0; y < size; y += 1) {
      for (let x = 0; x < size; x += 1) {
        const inFinder = (x < 8 && y < 8)
          || (x >= size - 8 && y < 8)
          || (x < 8 && y >= size - 8);
        if (!inFinder) {
          const byte = hashBytes[Math.floor(bitIdx / 8) % hashBytes.length];
          const bit = Math.floor(byte / (2 ** (bitIdx % 8))) % 2;
          if (bit === 1) {
            rects.push(`<rect x="${x * cell}" y="${y * cell}" width="${cell}" height="${cell}" fill="#0f172a"/>`);
          }
          bitIdx += 1;
        }
      }
    }

    const total = size * cell;
    return `<svg xmlns="http://www.w3.org/2000/svg" width="${total}" height="${total}" viewBox="0 0 ${total} ${total}">${rects.join('')}</svg>`;
  }

  /**
   * Renders a print-ready A4/Thermal HTML Boarding Pass with embedded QR verification graphic.
   */
  renderPrintableTicketHtml(ticket) {
    const depTime = new Date(ticket.departureTime).toLocaleString('en-IN', {
      dateStyle: 'medium',
      timeStyle: 'short',
      timeZone: 'Asia/Kolkata',
    });
    const arrTime = new Date(ticket.arrivalTime).toLocaleString('en-IN', {
      dateStyle: 'medium',
      timeStyle: 'short',
      timeZone: 'Asia/Kolkata',
    });
    const qrSvg = this.buildQrMatrixSvg(ticket.qrSignature);
    const paymentMetaParts = [];
    if (ticket.payment?.method) {
      paymentMetaParts.push(ticket.payment.method.replace('_', ' '));
    }
    if (ticket.payment?.upiApp) {
      paymentMetaParts.push(ticket.payment.upiApp);
    } else if (ticket.payment?.upiId) {
      paymentMetaParts.push(ticket.payment.upiId);
    }
    if (ticket.payment?.cardLast4) {
      const network = ticket.payment.cardNetwork ? `${ticket.payment.cardNetwork} ` : '';
      paymentMetaParts.push(`${network}**** ${ticket.payment.cardLast4}`);
    }
    const paymentSummaryLine = paymentMetaParts.length > 0
      ? `<div style="font-size:12px; color:#475569; margin-top:4px;">Paid via ${paymentMetaParts.join(' • ')}</div>`
      : '';

    const passengerRows = (ticket.passengers || [])
      .map(
        (p, i) => `
        <tr>
          <td>${i + 1}</td>
          <td><strong>${p.name}</strong></td>
          <td>${p.age} / ${p.gender}</td>
          <td><span class="seat-badge">${p.seatNumber}</span></td>
          <td style="text-align:right">INR ${p.seatFare}</td>
        </tr>`,
      )
      .join('');

    return `<!DOCTYPE html>
<html lang="en">
<head>
<meta charset="UTF-8" />
<title>Bus E-Ticket - ${ticket.pnr}</title>
<style>
  body { font-family: -apple-system, BlinkMacSystemFont, "Segoe UI", Roboto, sans-serif; background: #f8fafc; color: #0f172a; margin: 0; padding: 24px; }
  .ticket { max-width: 760px; margin: 0 auto; background: #ffffff; border: 1px solid #cbd5e1; border-radius: 12px; overflow: hidden; box-shadow: 0 4px 16px rgba(15,23,42,0.06); }
  .header { background: #1e40af; color: #ffffff; padding: 20px 28px; display: flex; justify-content: space-between; align-items: center; }
  .header h1 { margin: 0; font-size: 20px; }
  .pnr-box { text-align: right; }
  .pnr-label { font-size: 11px; opacity: 0.85; text-transform: uppercase; letter-spacing: 0.08em; }
  .pnr-val { font-size: 20px; font-weight: 700; letter-spacing: 0.05em; }
  .status-pill { display: inline-block; padding: 3px 10px; border-radius: 999px; font-size: 11px; font-weight: 700; background: ${ticket.status === 'CANCELLED' ? '#dc2626' : '#16a34a'}; color: #fff; margin-top: 4px; }
  .body { padding: 24px 28px; }
  .route-grid { display: flex; justify-content: space-between; align-items: center; background: #f1f5f9; border-radius: 8px; padding: 16px 20px; margin-bottom: 20px; }
  .city { font-size: 18px; font-weight: 700; }
  .sub { font-size: 12px; color: #475569; margin-top: 4px; }
  .info-grid { display: grid; grid-template-columns: 1fr 1fr auto; gap: 16px; margin-bottom: 22px; align-items: start; }
  .card { border: 1px solid #e2e8f0; border-radius: 8px; padding: 12px 14px; }
  .card h4 { margin: 0 0 6px 0; font-size: 12px; text-transform: uppercase; color: #64748b; }
  .card p { margin: 2px 0; font-size: 13px; }
  .qr-box { text-align: center; border: 1px solid #e2e8f0; border-radius: 8px; padding: 10px; }
  .qr-caption { font-size: 10px; color: #64748b; margin-top: 6px; }
  table { width: 100%; border-collapse: collapse; margin-top: 8px; font-size: 13px; }
  th { text-align: left; font-size: 11px; text-transform: uppercase; color: #64748b; border-bottom: 2px solid #e2e8f0; padding: 8px; }
  td { padding: 10px 8px; border-bottom: 1px solid #f1f5f9; }
  .seat-badge { background: #dbeafe; color: #1e40af; font-weight: 700; padding: 2px 8px; border-radius: 4px; }
  .footer { display: flex; justify-content: space-between; align-items: center; margin-top: 20px; padding-top: 16px; border-top: 1px dashed #cbd5e1; }
  .print-btn { background: #2563eb; color: #fff; border: none; padding: 10px 18px; border-radius: 6px; font-weight: 600; cursor: pointer; }
  @media print {
    body { background: #fff; padding: 0; }
    .ticket { border: none; box-shadow: none; }
    .print-btn { display: none; }
  }
</style>
</head>
<body>
  <div class="ticket">
    <div class="header">
      <div>
        <h1>${ticket.operatorName}</h1>
        <div style="font-size:13px; opacity:0.9; margin-top:4px;">${ticket.busName} (${ticket.busType}) • ${ticket.registrationNo}</div>
      </div>
      <div class="pnr-box">
        <div class="pnr-label">PNR Number</div>
        <div class="pnr-val">${ticket.pnr}</div>
        <div class="status-pill">${ticket.status}</div>
      </div>
    </div>
    <div class="body">
      <div class="route-grid">
        <div>
          <div class="city">${ticket.fromCity}</div>
          <div class="sub">Departure: ${depTime}</div>
        </div>
        <div style="font-size:18px; color:#64748b; font-weight:700;">&#8594;</div>
        <div style="text-align:right">
          <div class="city">${ticket.toCity}</div>
          <div class="sub">Arrival: ${arrTime}</div>
        </div>
      </div>

      <div class="info-grid">
        <div class="card">
          <h4>Boarding Point</h4>
          <p><strong>${ticket.boardingPoint?.name || ticket.fromCity}</strong></p>
          <p style="color:#64748b">${ticket.boardingPoint?.landmark || ''}</p>
        </div>
        <div class="card">
          <h4>Dropping Point</h4>
          <p><strong>${ticket.droppingPoint?.name || ticket.toCity}</strong></p>
          <p style="color:#64748b">${ticket.droppingPoint?.landmark || ''}</p>
        </div>
        <div class="qr-box">
          ${qrSvg}
          <div class="qr-caption">Conductor QR Pass</div>
        </div>
      </div>

      <h4 style="margin:0 0 6px 0; font-size:13px; color:#334155;">Passenger &amp; Seat Details</h4>
      <table>
        <thead>
          <tr><th>#</th><th>Passenger Name</th><th>Age / Gender</th><th>Seat</th><th style="text-align:right">Fare</th></tr>
        </thead>
        <tbody>${passengerRows}</tbody>
      </table>

      <div class="footer">
        <div>
          <div style="font-size:12px; color:#64748b;">Total Paid (incl. taxes &amp; convenience fee)</div>
          <div style="font-size:18px; font-weight:700;">INR ${ticket.totalAmount}</div>
          ${paymentSummaryLine}
        </div>
        <button class="print-btn" onclick="window.print()">Print Boarding Pass</button>
      </div>
    </div>
  </div>
</body>
</html>`;
  }
}

module.exports = new BusTicketService();
