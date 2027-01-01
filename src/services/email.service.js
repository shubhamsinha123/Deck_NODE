/* eslint-disable class-methods-use-this */
const axios = require('axios');

function escapeHtml(value) {
  return String(value ?? '')
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;');
}

function parseSenderAddress(rawSender, defaultName = 'Deck Digital') {
  if (!rawSender) return { name: defaultName, email: null };
  const match = String(rawSender).trim().match(/^(.*)<([^>]+)>$/);
  if (match) {
    return {
      name: match[1].trim().replace(/^"|"$/g, '') || defaultName,
      email: match[2].trim(),
    };
  }
  return { name: defaultName, email: String(rawSender).trim() };
}

class EmailService {
  async sendViaBrevo({
    to,
    subject,
    html,
    defaultSenderName = 'Deck Digital',
    replyTo,
  }) {
    const brevoKey = process.env.BREVO_API_KEY;
    if (!brevoKey || !to) {
      return {
        sent: false,
        to: to || null,
        error: 'Email service not configured or recipient missing',
      };
    }

    const parsedSender = parseSenderAddress(
      process.env.BREVO_SENDER_EMAIL,
      process.env.BREVO_SENDER_NAME || defaultSenderName,
    );
    if (!parsedSender.email) {
      return {
        sent: false,
        to,
        provider: 'brevo',
        error: 'BREVO_SENDER_EMAIL must be set to your verified Brevo sender email',
      };
    }

    try {
      const payload = {
        sender: { name: parsedSender.name, email: parsedSender.email },
        to: [{ email: to }],
        subject,
        htmlContent: html,
      };
      if (replyTo && replyTo.email) {
        payload.replyTo = {
          email: String(replyTo.email).trim(),
          ...(replyTo.name ? { name: String(replyTo.name).trim() } : {}),
        };
      }

      const response = await axios.post(
        'https://api.brevo.com/v3/smtp/email',
        payload,
        {
          headers: {
            accept: 'application/json',
            'api-key': brevoKey,
            'content-type': 'application/json',
          },
          timeout: 10000,
        },
      );
      return {
        sent: true,
        to,
        provider: 'brevo',
        messageId: response.data?.messageId,
      };
    } catch (err) {
      const apiMsg = err.response?.data?.message || err.message;
      return {
        sent: false,
        to,
        provider: 'brevo',
        error: apiMsg || 'Brevo email delivery failed',
      };
    }
  }
}

const emailService = new EmailService();
emailService.escapeHtml = escapeHtml;
emailService.parseSenderAddress = parseSenderAddress;

module.exports = emailService;
