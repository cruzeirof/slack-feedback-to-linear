# Slack Feedback to Linear

A Slack message shortcut that uses AI to summarize product feedback and automatically creates Linear issues.

## How it Works

1. User clicks "More actions" (⋮) on any Slack message
2. Selects "📝 Send to Linear" shortcut
3. The integration:
   - Fetches the entire thread
   - Uses GPT-4o to summarize and structure the feedback
   - Creates a Linear issue with the summary

## Setup

### 1. Deploy to Vercel

```bash
# Clone or copy this folder
cd slack-feedback-to-linear

# Install dependencies
npm install

# Deploy to Vercel
vercel --prod
```

Note your deployment URL (e.g., `https://your-app.vercel.app`)

### 2. Create a Slack App

1. Go to [api.slack.com/apps](https://api.slack.com/apps)
2. Click **Create New App** → **From scratch**
3. Name it "Linear Feedback" and select your workspace

#### Configure OAuth & Permissions

Go to **OAuth & Permissions** and add these Bot Token Scopes:
- `channels:history` - Read messages in public channels
- `groups:history` - Read messages in private channels
- `chat:write` - Send messages
- `users:read` - Get user info for attribution

#### Create the Message Shortcut

Go to **Interactivity & Shortcuts**:

1. Toggle **Interactivity** ON
2. Set **Request URL** to: `https://your-app.vercel.app/api/slack/shortcut`
3. Under **Shortcuts**, click **Create New Shortcut**
4. Select **On messages**
5. Fill in:
   - Name: `Send to Linear`
   - Short description: `Summarize this feedback and create a Linear issue`
   - Callback ID: `send_to_linear`
6. Save

#### Install the App

Go to **Install App** and click **Install to Workspace**

Copy the **Bot User OAuth Token** (starts with `xoxb-`)

### 3. Get API Keys

#### Slack
- **Bot Token**: From Slack app's OAuth & Permissions page
- **Signing Secret**: From Basic Information → App Credentials

#### OpenAI
- Get an API key from [platform.openai.com](https://platform.openai.com/api-keys)

#### Linear
- Go to Linear → Settings → API → Create key

### 4. Configure Environment Variables

In Vercel Dashboard → Your Project → Settings → Environment Variables:

| Variable | Value |
|----------|-------|
| `SLACK_BOT_TOKEN` | `xoxb-your-token` |
| `SLACK_SIGNING_SECRET` | Your signing secret |
| `OPENAI_API_KEY` | `sk-...` |
| `LINEAR_API_KEY` | `lin_api_...` |
| `LINEAR_PROJECT_ID` | `0e707cb3-5518-4ed9-94a0-c91925751eb5` |
| `LINEAR_TEAM_ID` | `bfa1ac05-2108-4de9-9f40-48a0ea7d621a` |

### 5. Redeploy

After adding environment variables, redeploy:

```bash
vercel --prod
```

## Usage

1. Find a Slack message with product feedback
2. Click the **⋮** (more actions) button on the message
3. Select **Send to Linear**
4. Wait a few seconds for the AI to process
5. You'll receive a confirmation with a link to the new Linear issue

## What Gets Created

The Linear issue includes:
- **Title**: AI-generated summary title
- **Summary**: 2-3 sentence overview
- **User Problem**: What issue the user is experiencing
- **Suggested Improvement**: What they're requesting
- **Key Quotes**: Direct quotes from the conversation
- **Link**: Back to the original Slack thread

## Troubleshooting

### "Invalid signature" error
- Make sure `SLACK_SIGNING_SECRET` is correct
- Ensure the Request URL in Slack matches your Vercel deployment

### "Could not find messages"
- The bot needs to be invited to private channels: `/invite @Linear Feedback`
- Check bot has `channels:history` and `groups:history` scopes

### Shortcut not appearing
- Reinstall the app to your workspace after creating the shortcut
- Make sure you created a **message** shortcut, not a global shortcut
