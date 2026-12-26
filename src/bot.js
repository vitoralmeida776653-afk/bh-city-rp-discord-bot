const { Client, GatewayIntentBits, Partials, Events, MessageFlags } = require('discord.js');
const config = require('./config');
const { getDb } = require('./database/db');
const { handleButton, handleModal, handleSlashCommand } = require('./handlers/interactions');
const { runFullSetup } = require('./services/setupService');
const { baseEmbed } = require('./utils/embeds');

const client = new Client({
  intents: [
    GatewayIntentBits.Guilds,
    GatewayIntentBits.GuildMembers,
    GatewayIntentBits.GuildMessages,
    GatewayIntentBits.MessageContent
  ],
  partials: [Partials.Channel, Partials.Message, Partials.User]
});

client.once(Events.ClientReady, async (c) => {
  try {
    await getDb();
    console.log(`[BH CITY RP] Bot online como ${c.user.tag} | Banco de dados SQLite pronto.`);

    if (!config.guildId) {
      console.error('[AutoSetup] GUILD_ID nao configurado; setup automatico ignorado.');
      return;
    }

    const guild = await client.guilds.fetch(config.guildId);
    await guild.channels.fetch();
    const expectedEntryChannel = guild.channels.cache.find(channel => channel.name === '👋・boas-vindas');
    if (expectedEntryChannel) return;

    console.log('[AutoSetup] Canal inicial ausente; iniciando recuperacao da estrutura do servidor.');
    const result = await runFullSetup(guild, progress => {
      console.log(`[AutoSetup] ${progress}`);
    });
    console.log(`[AutoSetup] Recuperacao concluida: ${result.rolesCount} cargos, ${result.rolesFailed} falhas de cargo, ${result.channelsCount} canais, ${result.restored} acessos restaurados, ${result.failed} falhas de acesso.`);

    const temporaryChannels = guild.channels.cache.filter(channel => channel.name === '🔄・resetando-servidor');
    for (const channel of temporaryChannels.values()) {
      await channel.delete('Setup automatico recuperado com sucesso').catch(error => {
        console.error('[AutoSetup] Falha ao remover canal temporario:', error.message);
      });
    }
  } catch (error) {
    console.error('[ClientReady] Inicializacao/setup do servidor falhou:', error);
  }
});

// Entrada obrigatória: cargo Não Verificado + Boas-vindas
client.on(Events.GuildMemberAdd, async (member) => {
  try {
    const unverifiedRole = member.guild.roles.cache.find(r => r.name === '🔒 Não Verificado');
    if (unverifiedRole) {
      await member.roles.add(unverifiedRole).catch(error => {
        console.error(`[GuildMemberAdd] Falha ao aplicar cargo inicial em ${member.id}:`, error.message);
      });
    } else {
      console.error('[GuildMemberAdd] Cargo Não Verificado não encontrado; execute /configurar.');
    }

    const welcomeChannel = member.guild.channels.cache.find(c => c.name === '👋・boas-vindas');
    if (welcomeChannel) {
      const embed = baseEmbed(
        '👋 Bem-vindo ao BH CITY RP!',
        `Olá ${member}! Para liberar o acesso aos canais da comunidade, vá até o canal **📝・iniciar-cadastro** e clique em **INICIAR MEU CADASTRO**.`
      );
      await welcomeChannel.send({ content: `${member}`, embeds: [embed] }).catch(error => {
        console.error(`[GuildMemberAdd] Falha ao enviar boas-vindas para ${member.id}:`, error.message);
      });
    } else {
      console.error('[GuildMemberAdd] Canal boas-vindas não encontrado; execute /configurar.');
    }
  } catch (err) {
    console.error('[GuildMemberAdd] Erro:', err);
  }
});

// Roteamento central de interações
client.on(Events.InteractionCreate, async (interaction) => {
  try {
    if (interaction.isChatInputCommand()) {
      await handleSlashCommand(interaction);
    } else if (interaction.isButton()) {
      await handleButton(interaction);
    } else if (interaction.isModalSubmit()) {
      await handleModal(interaction);
    }
  } catch (err) {
    console.error('[InteractionCreate] Erro:', err);
    const msg = { content: '❌ Ocorreu um erro ao processar esta interação.', flags: MessageFlags.Ephemeral };
    if (interaction.replied || interaction.deferred) {
      await interaction.followUp(msg).catch(() => {});
    } else {
      await interaction.reply(msg).catch(() => {});
    }
  }
});

// Tratamento global de erros
process.on('unhandledRejection', (reason) => console.error('[UnhandledRejection]', reason));
process.on('uncaughtException', (err) => console.error('[UncaughtException]', err));

if (!config.token) {
  console.error('[ERRO] DISCORD_TOKEN não definido nas variáveis de ambiente.');
  process.exit(1);
}

client.login(config.token);
