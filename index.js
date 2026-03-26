require('dotenv').config();
const express = require('express');
const app = express();
const port = process.env.PORT || 3000;

app.get('/', (req, res) => {
  res.send('Bot is running!');
});

app.listen(port, () => {
  console.log(`Web server is listening on port ${port}`);
});

const { Client, GatewayIntentBits, Partials } = require('discord.js');
const TelegramBot = require('node-telegram-bot-api');
const path = require('path');
const fs = require('fs');
const os = require('os');
const ffmpeg = require('fluent-ffmpeg');
const ffmpegPath = require('ffmpeg-static');
ffmpeg.setFfmpegPath(ffmpegPath);

// --- Configuration ---
const DISCORD_TOKEN = process.env.DISCORD_TOKEN;
const TELEGRAM_TOKEN = process.env.TELEGRAM_TOKEN;

if (!DISCORD_TOKEN || !TELEGRAM_TOKEN) {
  console.error('Missing DISCORD_TOKEN or TELEGRAM_TOKEN in environment variables.');
  process.exit(1);
}

// --- State Management ---
// Map of Telegram Chat ID -> Active Discord Channel ID
const activeChannels = new Map();
// Map of Telegram Message ID -> { discordMessageId, discordChannelId }
const messageMap = new Map(); 

// --- Initialize Bots ---
const discordClient = new Client({ 
  intents: [
    GatewayIntentBits.Guilds, 
    GatewayIntentBits.GuildMessages, 
    GatewayIntentBits.MessageContent
  ],
  partials: [Partials.Message, Partials.Channel, Partials.Reaction]
});

const telegramBot = new TelegramBot(TELEGRAM_TOKEN, { polling: true });

// --- Helper Functions ---
// Gets the first guild the bot is in, or undefined.
const getPrimaryGuild = () => {
  return discordClient.guilds.cache.first();
};

// --- Telegram Events ---
telegramBot.onText(/\/(start|channels)/, async (msg) => {
  const chatId = msg.chat.id;
  
  const guild = getPrimaryGuild();
  if (!guild) {
    return telegramBot.sendMessage(chatId, 'Discord bot is not in any server yet!');
  }

  // Fetch all text channels
  const channels = guild.channels.cache.filter(c => c.isTextBased());
  
  if (channels.size === 0) {
    return telegramBot.sendMessage(chatId, 'No text channels found in the Discord server.');
  }

  // Create inline keyboard
  const keyboard = [];
  let row = [];
  
  channels.forEach(channel => {
    row.push({ text: `#${channel.name}`, callback_data: `channel_${channel.id}` });
    if (row.length === 2) { // 2 buttons per row
      keyboard.push(row);
      row = [];
    }
  });
  if (row.length > 0) keyboard.push(row);

  telegramBot.sendMessage(chatId, 'Select a Discord channel to view and chat in:', {
    reply_markup: {
      inline_keyboard: keyboard
    }
  });
});

telegramBot.on('callback_query', async (query) => {
  const chatId = query.message.chat.id;
  const data = query.data;

  if (data.startsWith('channel_')) {
    const channelId = data.replace('channel_', '');
    const guild = getPrimaryGuild();
    
    if (guild) {
      const channel = guild.channels.cache.get(channelId);
      if (channel) {
        activeChannels.set(chatId, channelId);
        await telegramBot.sendMessage(chatId, `Successfully switched to #${channel.name}. Loading recent messages (last 30)...`);
        
        try {
          const messages = await channel.messages.fetch({ limit: 30 });
          const messagesArray = Array.from(messages.values()).reverse();
          
          for (const msg of messagesArray) {
            let textToSend = `**${msg.author.username}**: ${msg.content}`;
            if (msg.attachments.size > 0) {
              textToSend += `\n[Contains ${msg.attachments.size} attachment(s)]`;
              msg.attachments.forEach(att => {
                textToSend += `\n${att.url}`;
              });
            }
            
            // if textToSend is empty or just whitespace because it was only an unsupported embed
            if (!textToSend.trim() || textToSend === `**${msg.author.username}**: `) {
              textToSend = `**${msg.author.username}**: [Unsupported Embed or Message]`;
            }
            
            try {
              const sentMsg = await telegramBot.sendMessage(chatId, textToSend, { parse_mode: 'Markdown' });
              
              messageMap.set(sentMsg.message_id, {
                discordMessageId: msg.id,
                discordChannelId: channelId
              });
              
              // Small delay to prevent hitting Telegram API rate limits
              await new Promise(resolve => setTimeout(resolve, 300));
            } catch (sendErr) {
              console.error(`Failed to send historical message ${msg.id} to Telegram:`, sendErr);
            }
          }
          await telegramBot.sendMessage(chatId, `✅ Finished loading messages from #${channel.name}.`);
        } catch (fetchErr) {
          console.error('Error fetching historical messages:', fetchErr);
          await telegramBot.sendMessage(chatId, 'Failed to fetch historical messages. Make sure the bot has Read Message History permissions.');
        }

      } else {
        telegramBot.sendMessage(chatId, 'Channel not found!');
      }
    }
    
    telegramBot.answerCallbackQuery(query.id);
  }
});

telegramBot.on('message', async (msg) => {
  // Ignore commands
  if (msg.text && msg.text.startsWith('/')) return;

  const chatId = msg.chat.id;
  const activeChannelId = activeChannels.get(chatId);

  if (!activeChannelId) {
    return telegramBot.sendMessage(chatId, 'Please select a channel first using /channels');
  }

  const guild = getPrimaryGuild();
  if (!guild) return;

  const channel = guild.channels.cache.get(activeChannelId);
  if (!channel) return;

  try {
    let content = msg.text || msg.caption || '';
    let fileId = null;
    let isAudioOrVoice = false;

    if (msg.photo && msg.photo.length > 0) {
      fileId = msg.photo[msg.photo.length - 1].file_id;
    } else if (msg.video) {
      fileId = msg.video.file_id;
    } else if (msg.audio) {
      fileId = msg.audio.file_id;
      isAudioOrVoice = true;
    } else if (msg.voice) {
      fileId = msg.voice.file_id;
      isAudioOrVoice = true;
    } else if (msg.document) {
      fileId = msg.document.file_id;
    } else if (msg.animation) {
      fileId = msg.animation.file_id;
    }

    let discordFiles = [];
    let tempAudioPath = null;
    if (fileId) {
      try {
        if (isAudioOrVoice) {
          const tempDir = os.tmpdir();
          const downloadedPath = await telegramBot.downloadFile(fileId, tempDir);
          tempAudioPath = path.join(tempDir, `audio_${Date.now()}.mp3`);
          
          await new Promise((resolve, reject) => {
            ffmpeg(downloadedPath)
              .toFormat('mp3')
              .on('end', () => resolve())
              .on('error', (err) => reject(err))
              .save(tempAudioPath);
          });
          
          try { fs.unlinkSync(downloadedPath); } catch(e){} // cleanup original
          discordFiles.push({ attachment: tempAudioPath, name: 'audio.mp3' });
        } else {
          const fileUrl = await telegramBot.getFileLink(fileId);
          discordFiles.push(fileUrl);
        }
      } catch (err) {
        console.error('Failed to process file from Telegram:', err);
      }
    }

    if (!content && discordFiles.length === 0) {
      content = '[Unsupported message type or media]';
    }

    const sendOptions = {};
    if (content) sendOptions.content = content;
    if (discordFiles.length > 0) sendOptions.files = discordFiles;

    // Check if reply
    let messageSentToDiscord = false;
    if (msg.reply_to_message) {
      const replyMsgId = msg.reply_to_message.message_id;
      const mappedRef = messageMap.get(replyMsgId);
      
      if (mappedRef) {
        try {
          const originalMsg = await channel.messages.fetch(mappedRef.discordMessageId);
          await originalMsg.reply(sendOptions);
          messageSentToDiscord = true;
        } catch (err) {
          console.log('Original message not found for reply or fetch failed', err);
        }
      }
    }

    if (!messageSentToDiscord) {
      // Default: send normally
      await channel.send(sendOptions);
    }
    
    if (tempAudioPath) {
      try { fs.unlinkSync(tempAudioPath); } catch(e){}
    }
  } catch (error) {
    console.error('Failed to send message to Discord:', error);
    telegramBot.sendMessage(chatId, 'Failed to send message to Discord. Note: Files larger than 8MB/25MB require Discord Nitro.');
  }
});

// --- Discord Events ---
discordClient.on('ready', () => {
  console.log(`Discord bot logged in as ${discordClient.user.tag}`);
});

discordClient.on('messageCreate', async (message) => {
  // Ignore bots
  if (message.author.bot) return;

  const channelId = message.channel.id;
  
  // Forward to all active telegram chats listening to this channel
  for (const [chatId, activeId] of activeChannels.entries()) {
    if (activeId === channelId) {
      try {
        let textToSend = `**${message.author.username}**: ${message.content}`;
        
        // Handle attachments if any
        if (message.attachments.size > 0) {
          textToSend += `\n[Contains ${message.attachments.size} attachment(s)]`;
          message.attachments.forEach(att => {
            textToSend += `\n${att.url}`;
          });
        }
        
        const sentMsg = await telegramBot.sendMessage(chatId, textToSend, { parse_mode: 'Markdown' });
        
        // Save mapping for potential replies from Telegram
        messageMap.set(sentMsg.message_id, { 
          discordMessageId: message.id, 
          discordChannelId: channelId 
        });
        
      } catch (error) {
        console.error(`Failed to forward message to TG Chat ${chatId}:`, error);
      }
    }
  }
});

// --- Start the bot ---
discordClient.login(DISCORD_TOKEN);
console.log('Telegram bot is polling...');
