# Paystack Payment Integration - Setup Guide

## Overview
BWIP now supports Paystack for secure card payments (Visa, Mastercard, Verve). This integration provides:
- Secure card payment processing
- Automatic payment verification
- Support for one-time and subscription payments
- Webhook integration for real-time payment updates

## ✅ Completed Integration

### 1. Backend API Endpoints
- **POST /api/payment/paystack/initialize** - Initialize Paystack transaction
- **POST /api/payment/paystack/verify** - Manual transaction verification
- **POST /api/payment/paystack/webhook** - Webhook for automatic verification
- **GET /payment/callback** - Callback handler after payment

### 2. Frontend Updates
- Added Paystack payment card to payment.html
- Green-themed Paystack button with card icon
- Email input for Paystack checkout
- Redirects to Paystack secure checkout page

### 3. Payment Flow
1. User selects "Pay with Card" option
2. Enters email address
3. Clicks "Pay with Paystack"
4. Redirected to Paystack secure checkout
5. Completes payment on Paystack
6. Redirected back to app via callback
7. Payment verified and credits added

## Configuration Steps

### 1. Paystack Dashboard Setup

1. **Log in to Paystack Dashboard**
   - Go to https://dashboard.paystack.co/
   - Log in with your credentials

2. **Get API Keys**
   - Go to Settings → API Keys & Webhooks
   - Copy your Public Key (starts with `pk_`)
   - Copy your Secret Key (starts with `sk_`)

3. **Configure Webhook (Recommended)**
   - In Paystack Dashboard, go to Settings → Webhooks
   - Add webhook URL: `https://yourdomain.com/api/payment/paystack/webhook`
   - Select events: `charge.success`
   - Save the webhook

4. **Set Callback URL**
   - In Paystack Dashboard, go to Settings
   - Add callback URL: `https://yourdomain.com/payment/callback`
   - This ensures users are redirected back to your app after payment

### 2. Update .env File

Add your Paystack credentials to `.env`:

```env
# Paystack API Configuration
PAYSTACK_PUBLIC_KEY=your_public_key_here
PAYSTACK_SECRET_KEY=your_secret_key_here

# Other existing config...
JWT_SECRET=your-secret-key-change-in-production
PORT=3000
```

**Note:** The keys you provided have been added to the .env file. Please verify they are correct:
- Public Key should start with `pk_`
- Secret Key should start with `sk_`

### 3. Install Dependencies

The Paystack npm package has been installed:
```bash
npm install paystack
```

### 4. Restart Server

```bash
npm start
```

## Testing the Integration

### Test Mode (Sandbox)
Paystack doesn't have a separate sandbox - use test cards for testing:

**Test Card Numbers:**
- Success: `4084084084084081`
- Insufficient Funds: `4084084084084082`
- Card Expired: `4084084084084083`
- Incorrect PIN: `4084084084084084`

**Test Card Details:**
- Expiry: Any future date (e.g., 12/25)
- CVV: Any 3 digits (e.g., 123)
- PIN: Any 4 digits (e.g., 0000)

### Test Flow:
1. Start the server: `npm start`
2. Visit http://localhost:3000
3. Login or signup
4. Go to pricing page
5. Select a plan
6. Choose "Pay with Card"
7. Enter test email
8. Complete payment with test card
9. Verify redirect to index.html

## Production Deployment

### 1. Update Callback URLs
Replace localhost with your actual domain:
- Webhook: `https://yourdomain.com/api/payment/paystack/webhook`
- Callback: `https://yourdomain.com/payment/callback`

### 2. Enable Webhook Signature Verification
Uncomment the signature verification code in server.js (line 467-470):

```javascript
const crypto = require('crypto');
const hash = crypto.createHmac('sha512', process.env.PAYSTACK_SECRET_KEY)
  .update(JSON.stringify(req.body))
  .digest('hex');
if (hash !== req.headers['x-paystack-signature']) {
  return res.status(400).json({ error: 'Invalid signature' });
}
```

### 3. Use HTTPS
Paystack requires HTTPS for production callbacks. Ensure:
- Your hosting supports HTTPS
- SSL certificate is properly configured
- Callback URLs use `https://`

## Payment Methods Now Supported

1. **M-Pesa** - Mobile payment (Kenya)
2. **Bank Transfer** - Direct bank deposit
3. **Paystack Card** - Visa, Mastercard, Verve (International)

## Troubleshooting

**Payment initialization fails:**
- Check Paystack keys in .env
- Verify keys are correct (public starts with `pk_`, secret with `sk_`)
- Check server logs for errors

**Callback not working:**
- Ensure callback URL is set in Paystack dashboard
- Check server is accessible from internet
- Verify webhook is configured correctly

**Payment not verified:**
- Check webhook is receiving events
- Verify metadata includes payment_id
- Check database for payment record

**Test card declined:**
- Use correct test card numbers
- Ensure expiry date is in future
- Use valid CVV (3 digits)

## Security Notes

- Never commit .env file to git
- Keep Paystack secret key secure
- Enable webhook signature verification in production
- Use HTTPS for all payment-related requests
- Monitor Paystack dashboard for suspicious activity

## Support

For Paystack-specific issues:
- Paystack Documentation: https://paystack.com/docs
- Paystack Support: support@paystack.co

For BWIP integration issues:
- Check server logs
- Verify database connection
- Ensure all dependencies are installed
