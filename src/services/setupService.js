const {
  ChannelType,
  PermissionFlagsBits,
  ActionRowBuilder,
  ButtonBuilder,
  ButtonStyle
} = require('discord.js');
const {
  GLOBAL_ADMIN_ROLES,
  CORREGEDORIA_ROLES,
  INFLUENCER_ROLES,
  CORPORATIONS
} = require('../data/hierarchies');
const { getDb } = require('../database/db');
const { baseEmbed } = require('../utils/embeds');
const config = require('../config');

async function ensureRole(guild, roleDef) {
  let role = guild.roles.cache.find(r => r.name === roleDef.name);
  if (!role) {
    role = await guild.roles.create({
      name: roleDef.name,
      color: roleDef.color || config.colors.darkBlue,
      permissions: roleDef.permissions || [],
      hoist: Boolean(roleDef.hoist),
      reason: 'Configuração automática BH CITY RP'
    });
  }
  return role;
}

async function ensureAllRoles(guild, onProgress = () => {}) {
  const created = {};
  let processed = 0;
  let failedRoles = 0;
  let roleCreationStalled = false;
  const ensureAndReport = async (roleDef) => {
    processed += 1;
    if (!roleCreationStalled) {
      let timeout;
      try {
        created[roleDef.name] = await Promise.race([
          ensureRole(guild, roleDef),
          new Promise((_, reject) => {
            timeout = setTimeout(() => reject(new Error('tempo limite excedido ao criar/verificar o cargo')), 15000);
          })
        ]);
      } catch (error) {
        failedRoles += 1;
        roleCreationStalled = true;
        console.error(`[Setup] Cargo ${roleDef.name} falhou ou demorou demais: ${error.message}. O setup vai continuar com os canais.`);
        await onProgress(`A API de cargos travou em ${roleDef.name}; continuando a criacao dos canais publicos.`);
      } finally {
        clearTimeout(timeout);
      }
    } else {
      failedRoles += 1;
    }
    if (processed % 20 === 0) await onProgress(`Cargos verificados: ${processed}.`);
  };
  for (const r of GLOBAL_ADMIN_ROLES) {
    await ensureAndReport(r);
  }
  for (const r of CORREGEDORIA_ROLES) {
    await ensureAndReport(r);
  }
  for (const r of INFLUENCER_ROLES) {
    await ensureAndReport(r);
  }
  for (const corp of Object.values(CORPORATIONS)) {
    await ensureAndReport({
      name: corp.mainRole,
      color: corp.color,
      hoist: true
    });
    for (const rank of corp.ranks) {
      await ensureAndReport({
        name: rank.name,
        color: corp.color,
        hoist: false
      });
    }
    for (const unit of corp.units) {
      await ensureAndReport({
        name: unit,
        color: corp.color,
        hoist: false
      });
    }
  }
  return { roles: created, failedRoles };
}

async function ensureCategory(guild, name, permissionOverwrites = []) {
  let cat = guild.channels.cache.find(c => c.type === ChannelType.GuildCategory && c.name === name);
  if (!cat) {
    cat = await guild.channels.create({
      name,
      type: ChannelType.GuildCategory,
      permissionOverwrites
    });
  } else {
    await cat.edit({
      permissionOverwrites,
      reason: 'Reconciliar permissões da estrutura BH CITY RP'
    });
  }
  return cat;
}

async function ensureTextChannel(guild, name, parentId, permissionOverwrites = null, syncPermissions = false) {
  let ch = guild.channels.cache.find(c => c.type === ChannelType.GuildText && c.name === name);
  if (!ch) {
    const options = { name, type: ChannelType.GuildText, parent: parentId };
    if (permissionOverwrites && !syncPermissions) options.permissionOverwrites = permissionOverwrites;
    ch = await guild.channels.create(options);
  } else if (syncPermissions) {
    await ch.setParent(parentId, { lockPermissions: true, reason: 'Sync registered access with category' });
  } else {
    const options = { parent: parentId, reason: 'Reconcile BH CITY RP permissions' };
    if (permissionOverwrites) options.permissionOverwrites = permissionOverwrites;
    await ch.edit(options);
  }
  return ch;
}

function isRegisteredAccessCategory(category) {
  const normalized = category.name.normalize('NFD').replace(/[\u0300-\u036f]/g, '').toLowerCase();
  return ['central de informacoes', 'comunidade', 'atendimento', 'central da corregedoria', 'central de corporacoes', 'central de influenciadores']
    .some(fragment => normalized.includes(fragment));
}

async function grantRegisteredMemberAccess(guild, member) {
  const categories = guild.channels.cache.filter(channel =>
    channel.type === ChannelType.GuildCategory && isRegisteredAccessCategory(channel)
  );
  for (const category of categories.values()) {
    await category.permissionOverwrites.edit(member.id, {
      ViewChannel: true,
      ReadMessageHistory: true,
      SendMessages: true
    }, { reason: 'Grant channel access to registered member' });
  }
  if (categories.size === 0) throw new Error('Registered access categories not found.');
}

async function restoreRegisteredMemberAccess(guild, citizenRole, unverifiedRole) {
  const db = await getDb();
  const registrations = await db.all('SELECT user_id FROM registrations');
  if (!citizenRole) console.warn('[AcessoCadastro] Cargo de cidadao indisponivel; aplicando acesso individual aos cadastrados.');
  let restored = 0;
  let failed = 0;

  for (let i = 0; i < registrations.length; i += 5) {
    const batch = registrations.slice(i, i + 5);
    const results = await Promise.all(batch.map(async ({ user_id: userId }) => {
      try {
        const member = await guild.members.fetch(userId);
        if (citizenRole && !member.roles.cache.has(citizenRole.id)) {
          await member.roles.add(citizenRole, 'Restaurar acesso de membro cadastrado');
        }
        if (unverifiedRole && member.roles.cache.has(unverifiedRole.id)) {
          await member.roles.remove(unverifiedRole, 'Cadastro concluído');
        }
        if (!citizenRole) await grantRegisteredMemberAccess(guild, member);
        return true;
      } catch (error) {
        console.error(`[AcessoCadastro] Falha ao restaurar um cadastro: ${error.message}`);
        return false;
      }
    }));
    restored += results.filter(Boolean).length;
    failed += results.filter(result => !result).length;
  }

  return { restored, failed };
}

async function upsertPanel(channel, panelKey, embed, components) {
  const db = await getDb();
  const existing = await db.get(`SELECT * FROM panels WHERE panel_key = ?`, [panelKey]);

  if (existing && existing.channel_id === channel.id) {
    try {
      const msg = await channel.messages.fetch(existing.message_id);
      if (msg) {
        await msg.edit({ embeds: [embed], components });
        return msg;
      }
    } catch (_) {
      // Mensagem apagada manualmente; recriar abaixo
    }
  }

  const sent = await channel.send({ embeds: [embed], components });
  await db.run(
    `INSERT INTO panels (panel_key, channel_id, message_id, updated_at)
     VALUES (?, ?, ?, CURRENT_TIMESTAMP)
     ON CONFLICT(panel_key) DO UPDATE SET
       channel_id = excluded.channel_id,
       message_id = excluded.message_id,
       updated_at = CURRENT_TIMESTAMP`,
    [panelKey, channel.id, sent.id]
  );
  return sent;
}

async function performFullSetup(guild, onProgress = () => {}) {
  const reportProgress = async (message) => {
    console.log(`[Setup] ${message}`);
    try {
      await onProgress(message);
    } catch (error) {
      console.error(`[Setup] Nao foi possivel informar o progresso: ${error.message}`);
    }
  };

  await reportProgress('Lendo os cargos e canais existentes...');
  await guild.roles.fetch();
  await guild.channels.fetch();

  await reportProgress('Verificando e criando cargos...');
  const roleSetup = await ensureAllRoles(guild, reportProgress);
  const roles = roleSetup.roles;
  const everyoneId = guild.roles.everyone.id;
  const unverifiedRole = roles['🔒 Não Verificado'];
  const citizenRole = roles['👤 Cidadão'];
  const adminRoles = [
    roles['👑 Dono do Jogo'],
    roles['🏛️ Secretário de Segurança Pública'],
    roles['⚙️ Administrador Geral'],
    roles['🛡️ Moderador Geral']
  ].filter(Boolean);
  const corregedoriaRoles = [
    roles['⚖️ Corregedor-Geral'],
    roles['🏛️ Corregedor-Adjunto'],
    roles['🔎 Corregedor'],
    roles['📋 Auxiliar da Corregedoria']
  ].filter(Boolean);

  const entryOverwrites = [
    { id: everyoneId, allow: [PermissionFlagsBits.ViewChannel, PermissionFlagsBits.ReadMessageHistory], deny: [PermissionFlagsBits.SendMessages] },
    ...adminRoles.map(r => ({ id: r.id, allow: [PermissionFlagsBits.ViewChannel, PermissionFlagsBits.SendMessages, PermissionFlagsBits.ManageMessages] }))
  ];

  const citizenOnlyOverwrites = [
    {
      id: everyoneId,
      ...(citizenRole
        ? { deny: [PermissionFlagsBits.ViewChannel] }
      : { deny: [PermissionFlagsBits.ViewChannel] })
    },
    ...(citizenRole && unverifiedRole ? [{ id: unverifiedRole.id, deny: [PermissionFlagsBits.ViewChannel] }] : []),
    ...(citizenRole ? [{ id: citizenRole.id, allow: [PermissionFlagsBits.ViewChannel, PermissionFlagsBits.ReadMessageHistory] }] : []),
    ...adminRoles.map(r => ({ id: r.id, allow: [PermissionFlagsBits.ViewChannel, PermissionFlagsBits.SendMessages, PermissionFlagsBits.ManageChannels] }))
  ];

  const adminOnlyOverwrites = [
    { id: everyoneId, deny: [PermissionFlagsBits.ViewChannel] },
    ...adminRoles.map(r => ({ id: r.id, allow: [PermissionFlagsBits.ViewChannel, PermissionFlagsBits.SendMessages, PermissionFlagsBits.ReadMessageHistory] }))
  ];

  const corregedoriaOnlyOverwrites = [
    { id: everyoneId, deny: [PermissionFlagsBits.ViewChannel] },
    ...adminRoles.map(r => ({ id: r.id, allow: [PermissionFlagsBits.ViewChannel, PermissionFlagsBits.SendMessages, PermissionFlagsBits.ReadMessageHistory] })),
    ...corregedoriaRoles.map(r => ({ id: r.id, allow: [PermissionFlagsBits.ViewChannel, PermissionFlagsBits.SendMessages, PermissionFlagsBits.ReadMessageHistory] }))
  ];

  const corporationOnlyOverwrites = (corp) => [
    { id: everyoneId, deny: [PermissionFlagsBits.ViewChannel] },
    ...adminRoles.map(r => ({ id: r.id, allow: [PermissionFlagsBits.ViewChannel, PermissionFlagsBits.SendMessages, PermissionFlagsBits.ReadMessageHistory] })),
    ...[corp.mainRole, ...corp.ranks.map(rank => rank.name), ...corp.units]
      .map(name => roles[name])
      .filter(Boolean)
      .map(role => ({ id: role.id, allow: [PermissionFlagsBits.ViewChannel, PermissionFlagsBits.SendMessages, PermissionFlagsBits.ReadMessageHistory] }))
  ];

  // Categorias e canais
  const structure = [
    {
      cat: '👋 CENTRAL DE ENTRADA',
      overwrites: entryOverwrites,
      channels: ['👋・boas-vindas', '📝・iniciar-cadastro', '📋・acompanhar-cadastro', '❓・ajuda']
    },
    {
      cat: '📌 CENTRAL DE INFORMAÇÕES',
      overwrites: citizenOnlyOverwrites,
      channels: ['📢・avisos', '📜・regras', '🌆・sobre-bh-city', '📅・novidades']
    },
    {
      cat: '💬 COMUNIDADE',
      overwrites: citizenOnlyOverwrites,
      channels: ['💬・chat-geral', '📸・mídia', '🤝・parcerias', '📊・enquetes', '🎮・informações-do-jogo']
    },
    {
      cat: '🎫 ATENDIMENTO',
      overwrites: citizenOnlyOverwrites,
      channels: ['🎟️・abrir-atendimento']
    },
    {
      cat: '🔒・tickets-privados',
      overwrites: adminOnlyOverwrites,
      channels: []
    },
    {
      cat: '⚖️ CENTRAL DA CORREGEDORIA',
      overwrites: citizenOnlyOverwrites,
      channels: [
        { name: '⚖️・menu-corregedoria', ow: citizenOnlyOverwrites },
        { name: '📨・registrar-denúncia', ow: citizenOnlyOverwrites },
        { name: '⚖️・denúncias', ow: citizenOnlyOverwrites },
        { name: '📂・denúncias-recebidas', ow: corregedoriaOnlyOverwrites },
        { name: '🔍・denúncias-em-análise', ow: corregedoriaOnlyOverwrites },
        { name: '✅・denúncias-concluídas', ow: corregedoriaOnlyOverwrites },
        { name: '📋・histórico-de-denúncias', ow: corregedoriaOnlyOverwrites },
        { name: '📚・histórico-corregedoria', ow: corregedoriaOnlyOverwrites }
      ]
    },
    {
      cat: '🏛️ CENTRAL DE CORPORAÇÕES',
      overwrites: citizenOnlyOverwrites,
      channels: [
        '🏛️・menu-corporacoes',
        '🚔・pmmg',
        '🚓・prf',
        '🪖・exército-brasileiro',
        '🕵️・pcmg',
        '🚒・cbmmg',
        '🚔・ingresso-pmmg',
        '🚓・ingresso-prf',
        '🪖・ingresso-exercito',
        '🕵️・ingresso-pcmg',
        '🚒・ingresso-cbmmg',
        { name: '📋・solicitações-corporacoes', ow: adminOnlyOverwrites }
      ]
    },
    {
      cat: '⭐ CENTRAL DE INFLUENCIADORES',
      overwrites: citizenOnlyOverwrites,
      channels: [
        '📣・anúncios-influencers',
        '⭐・seja-influencer',
        '📝・candidatura-influencer',
        '📊・painel-influencer',
        '📈・ranking-de-indicações',
        '🏆・destaques',
        '🏆・influenciadores-destaque',
        '🎟️・códigos-de-divulgação'
      ]
    },
    {
      cat: '🔐 ADMINISTRAÇÃO',
      overwrites: adminOnlyOverwrites,
      channels: [
        '📊・painel-administrativo',
        '📋・cadastros',
        '📂・solicitações-de-cargos',
        '📚・logs-bot',
        '📈・relatórios'
      ]
    }
  ];

  const channelsMap = {};
  let groupsProcessed = 0;
  await reportProgress('Criando categorias, canais e permissoes...');
  for (const group of structure) {
    const cat = await ensureCategory(guild, group.cat, group.overwrites);
    for (const chDef of group.channels) {
      if (typeof chDef === 'string') {
        const normalizedName = chDef.toLowerCase();
        const corporation = Object.values(CORPORATIONS).find(corp =>
          normalizedName.endsWith(corp.id.toLowerCase()) || (corp.id === 'EB' && normalizedName.includes('brasileiro'))
        );
        const restrictedCorporationChannel = corporation && !normalizedName.includes('ingresso-');
        const overwrites = restrictedCorporationChannel ? corporationOnlyOverwrites(corporation) : group.overwrites;
        channelsMap[chDef] = await ensureTextChannel(guild, chDef, cat.id, overwrites, !citizenRole && !restrictedCorporationChannel);
      } else {
        channelsMap[chDef.name] = await ensureTextChannel(guild, chDef.name, cat.id, chDef.ow, !citizenRole && chDef.ow === citizenOnlyOverwrites);
      }
    }
    groupsProcessed += 1;
    await reportProgress('Categorias e canais processados: ' + groupsProcessed + '/' + structure.length + '.');
  }

  // Publicar painéis
  if (channelsMap['📝・iniciar-cadastro']) {
    const embed = baseEmbed(
      '📋 CADASTRO OBRIGATÓRIO — BH CITY RP',
      `Seja bem-vindo ao **BH CITY RP**! Para acessar nossa comunidade, participar do roleplay e visualizar os canais do servidor, você precisa concluir seu cadastro.

Clique no botão abaixo para preencher seus dados de personagem.`
    );
    const row = new ActionRowBuilder().addComponents(
      new ButtonBuilder()
        .setCustomId('btn_start_cadastro')
        .setLabel('INICIAR MEU CADASTRO')
        .setEmoji('📝')
        .setStyle(ButtonStyle.Primary)
    );
    await upsertPanel(channelsMap['📝・iniciar-cadastro'], 'panel_cadastro', embed, [row]);
  }

  if (channelsMap['🎟️・abrir-atendimento']) {
    const embed = baseEmbed(
      '🎫 CENTRAL DE ATENDIMENTO — BH CITY RP',
      'Precisa de ajuda? Escolha abaixo o tipo de atendimento que deseja abrir.\nUm canal privado será criado exclusivamente para você e nossa equipe.'
    );
    const row = new ActionRowBuilder().addComponents(
      new ButtonBuilder().setCustomId('btn_ticket_suporte').setLabel('SUPORTE GERAL').setEmoji('🎫').setStyle(ButtonStyle.Primary),
      new ButtonBuilder().setCustomId('btn_ticket_duvidas').setLabel('DÚVIDAS').setEmoji('❓').setStyle(ButtonStyle.Secondary),
      new ButtonBuilder().setCustomId('btn_ticket_denuncia').setLabel('DENÚNCIAS').setEmoji('⚖️').setStyle(ButtonStyle.Danger)
    );
    await upsertPanel(channelsMap['🎟️・abrir-atendimento'], 'panel_tickets', embed, [row]);
  }

  if (channelsMap['🏛️・menu-corporacoes']) {
    const embed = baseEmbed(
      '🏛️ CENTRAL DE CORPORAÇÕES — BH CITY RP',
      'Selecione a instituição na qual deseja ingressar.\n\n**Aviso:** As hierarquias são independentes dentro do roleplay e não representam autoridade real nas instituições.'
    );
    const row = new ActionRowBuilder().addComponents(
      new ButtonBuilder().setCustomId('btn_corp_PMMG').setLabel('PMMG').setEmoji('🚔').setStyle(ButtonStyle.Primary),
      new ButtonBuilder().setCustomId('btn_corp_PRF').setLabel('PRF').setEmoji('🚓').setStyle(ButtonStyle.Primary),
      new ButtonBuilder().setCustomId('btn_corp_EB').setLabel('Exército').setEmoji('🪖').setStyle(ButtonStyle.Success),
      new ButtonBuilder().setCustomId('btn_corp_PCMG').setLabel('PCMG').setEmoji('🕵️').setStyle(ButtonStyle.Secondary),
      new ButtonBuilder().setCustomId('btn_corp_CBMMG').setLabel('CBMMG').setEmoji('🚒').setStyle(ButtonStyle.Danger)
    );
    await upsertPanel(channelsMap['🏛️・menu-corporacoes'], 'panel_corporacoes', embed, [row]);
  }

  if (channelsMap['⚖️・menu-corregedoria']) {
    const embed = baseEmbed(
      '⚖️ CENTRAL DA CORREGEDORIA — BH CITY RP',
      'Canal oficial para registro de denúncias, acompanhamento e consulta de protocolos.\nTodas as denúncias são sigilosas e acessíveis apenas à Corregedoria.'
    );
    const row = new ActionRowBuilder().addComponents(
      new ButtonBuilder().setCustomId('btn_corr_denunciar').setLabel('DENUNCIAR UM MEMBRO').setEmoji('⚖️').setStyle(ButtonStyle.Danger),
      new ButtonBuilder().setCustomId('btn_corr_acompanhar').setLabel('ACOMPANHAR DENÚNCIA').setEmoji('📨').setStyle(ButtonStyle.Primary),
      new ButtonBuilder().setCustomId('btn_corr_protocolo').setLabel('CONSULTAR PROTOCOLO').setEmoji('📋').setStyle(ButtonStyle.Secondary),
      new ButtonBuilder().setCustomId('btn_ticket_denuncia').setLabel('FALAR COM A CORREGEDORIA').setEmoji('🛡️').setStyle(ButtonStyle.Success)
    );
    await upsertPanel(channelsMap['⚖️・menu-corregedoria'], 'panel_corregedoria', embed, [row]);
  }

  if (channelsMap['⭐・seja-influencer']) {
    const embed = baseEmbed(
      '⭐ TORNE-SE UM INFLUENCIADOR BH CITY',
      'Faça parte da equipe oficial de divulgação do **BH CITY RP**. Divulgue o servidor, participe de campanhas, conquiste reconhecimento e acompanhe seus resultados.'
    );
    const row = new ActionRowBuilder().addComponents(
      new ButtonBuilder().setCustomId('btn_inf_apply').setLabel('QUERO SER INFLUENCIADOR').setEmoji('⭐').setStyle(ButtonStyle.Primary),
      new ButtonBuilder().setCustomId('btn_inf_req').setLabel('REQUISITOS').setEmoji('📋').setStyle(ButtonStyle.Secondary),
      new ButtonBuilder().setCustomId('btn_ticket_duvidas').setLabel('DÚVIDAS').setEmoji('❓').setStyle(ButtonStyle.Success)
    );
    await upsertPanel(channelsMap['⭐・seja-influencer'], 'panel_seja_influencer', embed, [row]);
  }

  if (channelsMap['📊・painel-influencer']) {
    const embed = baseEmbed(
      '📊 PAINEL DO INFLUENCIADOR — BH CITY RP',
      'Acompanhe seus resultados, código individual de divulgação, indicações verificadas e posição no ranking oficial.'
    );
    const row1 = new ActionRowBuilder().addComponents(
      new ButtonBuilder().setCustomId('btn_inf_stats').setLabel('MEUS RESULTADOS').setEmoji('📊').setStyle(ButtonStyle.Primary),
      new ButtonBuilder().setCustomId('btn_inf_code').setLabel('MEU CÓDIGO').setEmoji('🎟️').setStyle(ButtonStyle.Success),
      new ButtonBuilder().setCustomId('btn_inf_refs').setLabel('MINHAS INDICAÇÕES').setEmoji('📈').setStyle(ButtonStyle.Secondary)
    );
    const row2 = new ActionRowBuilder().addComponents(
      new ButtonBuilder().setCustomId('btn_inf_ranking').setLabel('RANKING').setEmoji('🏆').setStyle(ButtonStyle.Primary),
      new ButtonBuilder().setCustomId('btn_ticket_suporte').setLabel('SUPORTE AO INFLUENCIADOR').setEmoji('📩').setStyle(ButtonStyle.Secondary)
    );
    await upsertPanel(channelsMap['📊・painel-influencer'], 'panel_influencer_dashboard', embed, [row1, row2]);
  }

  await reportProgress('Restaurando acesso dos membros cadastrados...');
  const accessRepair = await restoreRegisteredMemberAccess(guild, citizenRole, unverifiedRole);
  const result = { rolesCount: Object.keys(roles).length, rolesFailed: roleSetup.failedRoles, channelsCount: Object.keys(channelsMap).length, ...accessRepair };
  await reportProgress(`Setup finalizado: ${result.rolesCount} cargos, ${result.rolesFailed} falhas de cargo e ${result.channelsCount} canais; ${result.restored} acessos restaurados; ${result.failed} falhas de acesso.`);
  return result;
}

let setupQueue = Promise.resolve();

async function runFullSetup(guild, onProgress = () => {}) {
  let release;
  const currentTurn = new Promise(resolve => { release = resolve; });
  const previousTurn = setupQueue;
  setupQueue = previousTurn.then(() => currentTurn);
  await previousTurn;
  try {
    return await performFullSetup(guild, onProgress);
  } finally {
    release();
  }
}

module.exports = { runFullSetup, upsertPanel, grantRegisteredMemberAccess };
