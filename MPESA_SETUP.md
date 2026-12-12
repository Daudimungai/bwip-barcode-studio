# M-Pesa Payment Verification Integration

This barcode generator now includes M-Pesa payment verification functionality. Users can verify M-Pesa payments by entering or scanning transaction codes.

## Features

- **Transaction Code Verification**: Enter M-Pesa transaction codes to verify payments
- **SMS Scanning**: Scan M-Pesa SMS messages (requires native app permissions)
- **Payment History**: Track all verified payments locally
- **Real-time API Integration**: Uses Safaricom Daraja API for live verification
- **Demo Mode**: Works without API credentials for testing

## Setup Instructions

### 1. Get M-Pesa Daraja API Credentials

1. Go to [Safaricom Developer Portal](https://developer.safaricom.co.ke/)
2. Create an account or log in
3. Create a new app in the Daraja portal
4. Copy your **Consumer Key** and **Consumer Secret**
5. Get your **Passkey** from the portal
6. Note your **Paybill Number** or **Till Number**

### 2. Configure Environment Variables

Copy the example environment file:
```bash
cp .env.example .env
```

Edit `.env` with your credentials:
```env
MPESA_CONSUMER_KEY=your_actual_consumer_key
MPESA_CONSUMER_SECRET=your_actual_consumer_secret
MPESA_PASSKEY=your_actual_passkey
MPESA_SHORTCODE=174379
MPESA_ENV=sandbox
PORT=3000
```

### 3. Install Dependencies

```bash
npm install
```

### 4. Start the Server

```bash
npm start
```

The application will be available at `http://localhost:3000`

## Usage

### For Users

1. Navigate to the **M-Pesa Payment** tab
2. Enter your **Paybill Number** and **Account Number**
3. Optionally enter the **Expected Amount** and **Phone Number**
4. Enter the **M-Pesa Transaction Code** from the SMS (e.g., `QWE1234567`)
5. Click **Verify Payment**
6. View the verification result

### For Developers

#### API Endpoint

**POST** `/api/mpesa/verify`

Request body:
```json
{
  "transactionCode": "QWE1234567",
  "paybill": "174379",
  "account": "YOUR_ACCOUNT",
  "phone": "2547XXXXXXXX"
}
```

Response:
```json
{
  "success": true,
  "transactionCode": "QWE1234567",
  "amount": 1000,
  "phone": "2547XXXXXXXX",
  "date": "2024-01-15T10:30:00Z",
  "status": "Completed",
  "details": { ... }
}
```

## Testing Without API Credentials

The system includes a demo mode that simulates verification when API credentials are not configured. This is useful for testing the UI and workflow.

To test in demo mode:
1. Leave the environment variables empty or don't configure them
2. Enter a 10-character transaction code (letters and numbers only)
3. The system will simulate a successful verification

## Security Notes

- **Never commit `.env` file to version control**
- API credentials are stored in environment variables
- Payment history is stored locally in the browser (localStorage)
- No sensitive payment data is stored on the server

## Production Deployment

When deploying to production:

1. Set `MPESA_ENV=production` in your environment variables
2. Use production credentials from Safaricom
3. Ensure your server is HTTPS-enabled
4. Configure proper CORS settings for your domain
5. Use environment variable management for your hosting platform

## Troubleshooting

### "M-Pesa API credentials not configured"
- Ensure you have created a `.env` file with valid credentials
- Check that the credentials are correctly copied from Safaricom portal

### "Failed to get M-Pesa access token"
- Verify your Consumer Key and Secret are correct
- Check that your app is active in the Daraja portal
- Ensure you're using the correct environment (sandbox vs production)

### "Transaction not found or invalid"
- Verify the transaction code is correct (10 characters)
- Check that the transaction was made to the correct paybill
- Ensure the transaction is recent (older transactions may not be queryable)

## Support

For issues with M-Pesa API:
- [Safaricom Developer Documentation](https://developer.safaricom.co.ke/)
- [Daraja API Documentation](https://developer.safaricom.co.ke/apis)

For issues with this integration:
- Check the browser console for JavaScript errors
- Check the server logs for API errors
- Ensure all dependencies are installed correctly
