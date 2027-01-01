/* eslint-disable class-methods-use-this */
const emailService = require('./email.service');

const { escapeHtml } = emailService;

function formatDisplayDate(rawDate, fallbackTime) {
  const source = rawDate || fallbackTime;
  if (!source) return 'N/A';

  const trimmed = String(source).trim();
  const parsed = /^\d{4}-\d{2}-\d{2}$/.test(trimmed)
    ? new Date(`${trimmed}T00:00:00+05:30`)
    : new Date(source);

  if (Number.isNaN(parsed.getTime())) return trimmed;
  return parsed.toLocaleDateString('en-GB', {
    day: 'numeric',
    month: 'short',
    year: 'numeric',
    timeZone: 'Asia/Kolkata',
  });
}

function formatDateTimeIST(value) {
  if (!value) return null;
  const parsed = new Date(value);
  if (Number.isNaN(parsed.getTime())) return String(value);
  return parsed.toLocaleString('en-GB', {
    day: 'numeric',
    month: 'short',
    year: 'numeric',
    hour: 'numeric',
    minute: '2-digit',
    hour12: true,
    timeZone: 'Asia/Kolkata',
  });
}

class BusEmailService {
  _formatPaymentLabel(ticket, booking, payment) {
    const p = payment || ticket?.payment || booking?.payment || {};
    const method = p.method || p.paymentMethod || booking?.paymentMethod || 'ONLINE';
    const parts = [String(method).replace(/_/g, ' ')];
    if (p.upiApp) parts.push(p.upiApp);
    if (p.cardLast4) {
      parts.push(`${p.cardNetwork ? `${p.cardNetwork} ` : ''}**** ${p.cardLast4}`);
    }
    return parts.join(' • ');
  }

  buildTicketEmailHtml({ ticket, booking, payment }) {
    const seats = (ticket.passengers || []).map((p) => p.seatNumber).filter(Boolean).join(', ');
    const paymentLabel = this._formatPaymentLabel(ticket, booking, payment);
    const formattedDate = formatDisplayDate(ticket.travelDate, ticket.departureTime);
    const depTime = formatDateTimeIST(ticket.departureTime) || formattedDate;
    const arrTime = formatDateTimeIST(ticket.arrivalTime);

    return `
      <div style="font-family: -apple-system, BlinkMacSystemFont, 'Segoe UI', Roboto, sans-serif; color: #0f172a; max-width: 600px;">
        <h2 style="color: #1e40af; margin-bottom: 8px;">Deck Bus Connect — Bus Boarding Pass Confirmed</h2>
        <p><strong>PNR:</strong> ${escapeHtml(ticket.pnr)} &bull; <strong>Date:</strong> ${escapeHtml(formattedDate)}</p>
        <p><strong>Route:</strong> ${escapeHtml(ticket.fromCity)} &rarr; ${escapeHtml(ticket.toCity)}</p>
        <p><strong>Departure:</strong> ${escapeHtml(depTime)}${arrTime ? ` &bull; <strong>Arrival:</strong> ${escapeHtml(arrTime)}` : ''}</p>
        <p><strong>Coach:</strong> ${escapeHtml(ticket.operatorName)} &mdash; ${escapeHtml(ticket.busName)} (${escapeHtml(ticket.registrationNo)})</p>
        ${seats ? `<p><strong>Seats:</strong> ${escapeHtml(seats)}</p>` : ''}
        <p><strong>Boarding:</strong> ${escapeHtml(ticket.boardingPoint?.name || ticket.fromCity)} &bull; <strong>Dropping:</strong> ${escapeHtml(ticket.droppingPoint?.name || ticket.toCity)}</p>
        <p><strong>Paid:</strong> &#8377;${escapeHtml(ticket.totalAmount)} (${escapeHtml(paymentLabel)})</p>
        <hr style="border: none; border-top: 1px dashed #cbd5e1; margin: 16px 0;" />
        <p style="color: #334155; font-size: 14px; line-height: 1.5; margin-bottom: 4px;">
          Please carry a valid photo ID and arrive at your boarding point at least 15 minutes before departure.
        </p>
        <p style="color: #1e40af; font-weight: 600; font-size: 14px; margin-top: 8px;">
          Thank you for booking with us. Have a safe and happy journey &mdash; we look forward to welcoming you on your next trip with Deck Bus Connect!
        </p>
      </div>
    `;
  }

  async sendBusTicketEmail({
    to,
    ticket,
    booking = null,
    payment = null,
  }) {
    if (!to || !ticket) {
      return {
        sent: false,
        to: to || null,
        error: 'Email service not configured or recipient missing',
      };
    }

    const subject = `Booking Confirmed • PNR ${ticket.pnr} (${ticket.fromCity} → ${ticket.toCity})`;
    const html = this.buildTicketEmailHtml({ ticket, booking, payment });

    return emailService.sendViaBrevo({
      to,
      subject,
      html,
      defaultSenderName: 'Deck Bus Connect',
    });
  }

  buildCancellationEmailHtml({ cancellation }) {
    const seats = (cancellation.releasedSeats || []).filter(Boolean).join(', ');
    const formattedDate = formatDisplayDate(cancellation.travelDate, cancellation.departureTime);
    const depTime = formatDateTimeIST(cancellation.departureTime);
    const hasRoute = cancellation.fromCity || cancellation.toCity;
    const refundAmt = Number(cancellation.refundAmount || 0);
    const deductionPct = cancellation.deductionPercent ?? 0;
    const deductionAmt = cancellation.deductionAmount ?? 0;
    const originalFare = cancellation.originalFare ?? cancellation.totalPaid;
    const refundMessage = refundAmt > 0
      ? `Your refund of <strong>&#8377;${escapeHtml(refundAmt)}</strong> has been initiated `
        + 'and will be credited to your original payment method within 3&ndash;5 business days.'
      : 'As per the operator cancellation slab for this departure window, '
        + 'no refund applies for this cancellation.';

    return `
      <div style="font-family: -apple-system, BlinkMacSystemFont, 'Segoe UI', Roboto, sans-serif; color: #0f172a; max-width: 600px;">
        <h2 style="color: #b91c1c; margin-bottom: 8px;">Deck Bus Connect — Booking Cancelled</h2>
        <p><strong>PNR:</strong> ${escapeHtml(cancellation.pnr)} &bull; <strong>Status:</strong> ${escapeHtml(cancellation.status || 'CANCELLED')}</p>
        ${hasRoute ? `<p><strong>Route:</strong> ${escapeHtml(cancellation.fromCity || '')} &rarr; ${escapeHtml(cancellation.toCity || '')}</p>` : ''}
        ${formattedDate !== 'N/A' ? `<p><strong>Travel Date:</strong> ${escapeHtml(formattedDate)}${depTime ? ` (${escapeHtml(depTime)})` : ''}</p>` : ''}
        ${seats ? `<p><strong>Cancelled Seats:</strong> ${escapeHtml(seats)}</p>` : ''}
        ${originalFare !== undefined ? `<p><strong>Ticket Base Fare:</strong> &#8377;${escapeHtml(originalFare)}</p>` : ''}
        <p><strong>Cancellation Fee:</strong> ${escapeHtml(deductionPct)}% (&#8377;${escapeHtml(deductionAmt)})</p>
        <p style="font-size: 16px; color: #15803d;"><strong>Refund Amount:</strong> &#8377;${escapeHtml(refundAmt)}</p>
        ${cancellation.reason ? `<p><strong>Reason:</strong> ${escapeHtml(cancellation.reason)}</p>` : ''}
        <hr style="border: none; border-top: 1px dashed #cbd5e1; margin: 16px 0;" />
        <p style="color: #334155; font-size: 14px; line-height: 1.5; margin-bottom: 4px;">
          ${refundMessage}
        </p>
        <p style="color: #1e40af; font-weight: 600; font-size: 14px; margin-top: 8px;">
          We hope to welcome you again soon on Deck Bus Connect!
        </p>
      </div>
    `;
  }

  async sendCancellationEmail({ to, cancellation }) {
    if (!to || !cancellation) {
      return {
        sent: false,
        to: to || null,
        error: 'Email service not configured or recipient missing',
      };
    }

    const refundAmt = Number(cancellation.refundAmount || 0);
    const subject = `Booking Cancelled • PNR ${cancellation.pnr} (Refund: ₹${refundAmt})`;
    const html = this.buildCancellationEmailHtml({ cancellation });

    return emailService.sendViaBrevo({
      to,
      subject,
      html,
      defaultSenderName: 'Deck Bus Connect',
    });
  }
}

module.exports = new BusEmailService();
