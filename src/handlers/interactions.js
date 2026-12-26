const {
  ModalBuilder,
  TextInputBuilder,
  TextInputStyle,
  ActionRowBuilder,
  ButtonBuilder,
  ButtonStyle,
  ChannelType,
  PermissionFlagsBits,
  MessageFlags
} = require('discord.js');
const { getDb } = require('../database/db');
const { CORPORATIONS } = require('../data/hierarchies');
const { baseEmbed, successEmbed, errorEmbed, infoEmbed, generateProtocol } = require('../utils/embeds');
const { isGlobalAdmin, isCorregedoria, canManageCorporationMember, logEvent } = require('../utils/auth');
const { runFullSetup } = require('../services/setupService');

function resolveCorporationRank(corporation, rankText) {
  const normalized = String(rankText || '').trim().normalize('NFD').replace(/[\u0300-\u036f]/g, '').toLocaleLowerCase('pt-BR');
  return corporation.ranks.find(rank =>
    rank.name.normalize('NFD').replace(/[\u0300-\u036f]/g, '').toLocaleLowerCase('pt-BR') === normalized
  ) || null;
}

async function syncCorporationRoles(guild, targetMember, corpId, rank = null) {
  const corporation = CORPORATIONS[corpId];
  if (!corporation) throw new Error('Corporacao invalida.');
  const managedNames = [corporation.mainRole, ...corporation.ranks.map(item => item.name), ...corporation.units];
  const managedRoles = guild.roles.cache.filter(role => managedNames.includes(role.name));
  const preservedRoleIds = targetMember.roles.cache
    .filter(role => role.id !== guild.id && !managedRoles.has(role.id))
    .map(role => role.id);
  const assignedRoleIds = [];
  if (rank) {
    const mainRole = managedRoles.find(role => role.name === corporation.mainRole);
    const rankRole = managedRoles.find(role => role.name === rank.name);
    if (!mainRole || !rankRole) throw new Error('Os cargos da corporacao nao estao configurados. Execute /configurar.');
    assignedRoleIds.push(mainRole.id, rankRole.id);
  }
  await targetMember.roles.set([...new Set([...preservedRoleIds, ...assignedRoleIds])], 'Sincronizar vinculo e patente da corporacao');
}

async function handleButton(interaction) {
  const { customId, guild, user, member } = interaction;
  const db = await getDb();

  // RESET TOTAL DO SERVIDOR (CONFIRMAÇÃO)
  if (customId === 'btn_reset_confirm_yes' || customId === 'btn_reset_confirm_rebuild') {
    if (interaction.user.id !== interaction.guild.ownerId) {
      return interaction.reply({ content: '❌ Apenas o **Dono do Servidor** pode confirmar o reset total.', flags: MessageFlags.Ephemeral });
    }
    const rebuild = true;
    await interaction.reply({ content: 'Reset completo iniciado. O bot vai excluir e reconstruir a estrutura; acompanhe o progresso aqui.', flags: MessageFlags.Ephemeral });

    const g = interaction.guild;
    let channelsDeleted = 0;
    let channelFailures = 0;
    let rolesDeleted = 0;
    let roleFailures = 0;
    await g.channels.fetch();
    await g.roles.fetch();

    // Criar canal temporário para manter o processo visível
    const tempChannel = await g.channels.create({
      name: '🔄・resetando-servidor',
      type: ChannelType.GuildText
    }).catch(() => null);

    if (tempChannel) {
      await tempChannel.send('🧹 **Excluindo todos os canais e categorias...**').catch(() => {});
    }
    const reportResetProgress = async (message) => {
      await interaction.editReply({ content: message }).catch(error => {
        console.error('[Reset] Falha ao atualizar progresso:', error.message);
      });
      if (tempChannel) {
        await tempChannel.send(message).catch(error => {
          console.error('[Reset] Falha ao publicar progresso:', error.message);
        });
      }
    };

    // 1. Excluir todos os canais e categorias (exceto o temporário)
    const channelsToDelete = [...g.channels.cache.values()].filter(ch => !tempChannel || ch.id !== tempChannel.id);
    for (const [index, ch] of channelsToDelete.entries()) {
      await ch.delete('Reset total solicitado pelo dono').catch(error => {
        channelFailures += 1;
        console.error(`[Reset] Falha ao excluir canal ${ch.id} (${ch.name}):`, error.message);
      });
      if (!g.channels.cache.has(ch.id)) channelsDeleted += 1;
      if ((index + 1) % 10 === 0 || index === channelsToDelete.length - 1) {
        await reportResetProgress(`Canais removidos: ${channelsDeleted}/${channelsToDelete.length}; falhas: ${channelFailures}.`);
      }
    }

    // 2. Excluir todos os cargos deletáveis (exceto @everyone, gerenciados/bots e acima do bot)
    await reportResetProgress('Excluindo cargos removiveis...');
    const botHighestPos = g.members.me?.roles.highest.position ?? 0;
    const rolesToDelete = [...g.roles.cache.values()];
    for (const [index, role] of rolesToDelete.entries()) {
      if (role.id === g.id || role.managed || role.position >= botHighestPos) {
        if ((index + 1) % 20 === 0 || index === rolesToDelete.length - 1) {
          await reportResetProgress(`Cargos removidos: ${rolesDeleted}; falhas: ${roleFailures}.`);
        }
        continue;
      }
      await role.delete('Reset total solicitado pelo dono').catch(error => {
        roleFailures += 1;
        console.error(`[Reset] Falha ao excluir cargo ${role.id} (${role.name}):`, error.message);
      });
      if (!g.roles.cache.has(role.id)) rolesDeleted += 1;
      if ((index + 1) % 20 === 0 || index === rolesToDelete.length - 1) {
        await reportResetProgress(`Cargos removidos: ${rolesDeleted}; falhas: ${roleFailures}.`);
      }
    }

    // 3. Limpar registros de painéis do banco de dados
    await db.run(`DELETE FROM panels`);

    if (rebuild) {
      if (tempChannel) {
        await tempChannel.send('🏗️ **Reconstruindo a estrutura completa do BH CITY RP...**').catch(() => {});
      }
      try {
        const result = await runFullSetup(g, async (progress) => {
          await interaction.editReply({ content: progress }).catch(error => {
            console.error('[Reset] Falha ao atualizar progresso:', error.message);
          });
          if (tempChannel) {
            await tempChannel.send(progress).catch(error => {
              console.error('[Reset] Falha ao publicar progresso:', error.message);
            });
          }
        });
        const summary = `Reset concluído: ${channelsDeleted} canais e ${rolesDeleted} cargos removidos; ${result.rolesCount} cargos gerenciados e ${result.channelsCount} canais recriados; ${result.restored} acessos restaurados, ${result.failed} falhas de acesso e ${channelFailures + roleFailures} falhas de exclusão.`;
        await interaction.editReply({ content: `✅ ${summary}` });
        if (tempChannel) await tempChannel.send(`✅ ${summary}`);
      } catch (error) {
        console.error('[Reset] Falha durante a reconstrução:', error);
        const message = `❌ A reconstrução falhou: ${error.message}. O canal temporário foi mantido para diagnóstico.`;
        await interaction.editReply({ content: message }).catch(() => {});
        if (tempChannel) await tempChannel.send(message).catch(() => {});
        return;
      }
      if (tempChannel) {
        setTimeout(() => tempChannel.delete().catch(error => {
          console.error('[Reset] Falha ao remover canal temporário:', error.message);
        }), 60000);
      }
    } else if (tempChannel) {
      await tempChannel.send('✅ **Servidor completamente limpo!** Todos os canais, categorias e cargos removíveis foram excluídos. Use `/configurar` quando quiser recriar a estrutura.').catch(() => {});
    }
    return;
  }

  if (customId === 'btn_reset_confirm_cancel') {
    return interaction.update({ content: '✅ Operação de reset cancelada. Nada foi excluído.', embeds: [], components: [] });
  }

  // 1. CADASTRO
  if (customId === 'btn_start_cadastro') {
    const existing = await db.get(`SELECT * FROM registrations WHERE user_id = ?`, [user.id]);
    const modal = new ModalBuilder()
      .setCustomId('modal_cadastro')
      .setTitle(existing ? 'Atualizar Cadastro — BH CITY RP' : 'Cadastro — BH CITY RP');

    modal.addComponents(
      new ActionRowBuilder().addComponents(
        new TextInputBuilder().setCustomId('char_name').setLabel('Nome do personagem').setStyle(TextInputStyle.Short).setRequired(true).setValue(existing?.character_name || '')
      ),
      new ActionRowBuilder().addComponents(
        new TextInputBuilder().setCustomId('char_age').setLabel('Idade do personagem').setStyle(TextInputStyle.Short).setRequired(true).setValue(existing?.character_age || '')
      ),
      new ActionRowBuilder().addComponents(
        new TextInputBuilder().setCustomId('roblox_user').setLabel('Nome de usuário no Roblox').setStyle(TextInputStyle.Short).setRequired(true).setValue(existing?.roblox_username || '')
      ),
      new ActionRowBuilder().addComponents(
        new TextInputBuilder().setCustomId('rp_exp').setLabel('Experiência em roleplay').setStyle(TextInputStyle.Short).setRequired(true).setValue(existing?.rp_experience || '')
      ),
      new ActionRowBuilder().addComponents(
        new TextInputBuilder().setCustomId('char_bio').setLabel('Apresentação do personagem').setStyle(TextInputStyle.Paragraph).setRequired(true).setValue(existing?.character_bio || '')
      )
    );
    return interaction.showModal(modal);
  }

  // 2. TICKETS
  if (['btn_ticket_suporte', 'btn_ticket_duvidas', 'btn_ticket_denuncia'].includes(customId)) {
    await interaction.deferReply({ flags: MessageFlags.Ephemeral });
    const typeMap = {
      btn_ticket_suporte: 'SUPORTE',
      btn_ticket_duvidas: 'DUVIDAS',
      btn_ticket_denuncia: 'DENUNCIAS'
    };
    const ticketType = typeMap[customId];

    const openTicket = await db.get(
      `SELECT * FROM tickets WHERE user_id = ? AND ticket_type = ? AND status = 'OPEN'`,
      [user.id, ticketType]
    );
    if (openTicket) {
      return interaction.editReply({
        embeds: [errorEmbed('Ticket já aberto', `Você já possui um ticket de **${ticketType}** aberto: <#${openTicket.channel_id}>.`)]
      });
    }

    const parent = guild.channels.cache.find(c => c.type === ChannelType.GuildCategory && c.name === '🔒・tickets-privados');
    const adminRoles = guild.roles.cache.filter(r =>
      ['👑 Dono do Jogo', '🏛️ Secretário de Segurança Pública', '⚙️ Administrador Geral', '🛡️ Moderador Geral'].includes(r.name)
    );

    const overwrites = [
      { id: guild.roles.everyone.id, deny: [PermissionFlagsBits.ViewChannel] },
      { id: user.id, allow: [PermissionFlagsBits.ViewChannel, PermissionFlagsBits.SendMessages, PermissionFlagsBits.ReadMessageHistory, PermissionFlagsBits.AttachFiles] },
      ...adminRoles.map(r => ({ id: r.id, allow: [PermissionFlagsBits.ViewChannel, PermissionFlagsBits.SendMessages, PermissionFlagsBits.ReadMessageHistory, PermissionFlagsBits.ManageMessages] }))
    ];

    const chName = `ticket-${ticketType.toLowerCase()}-${user.username.toLowerCase().replace(/[^a-z0-9]/g, '').slice(0, 12) || user.id.slice(-4)}`;
    const ticketChannel = await guild.channels.create({
      name: chName,
      type: ChannelType.GuildText,
      parent: parent?.id || null,
      permissionOverwrites: overwrites
    });

    await db.run(
      `INSERT INTO tickets (channel_id, user_id, ticket_type) VALUES (?, ?, ?)`,
      [ticketChannel.id, user.id, ticketType]
    );

    const embed = baseEmbed(
      `🎫 ATENDIMENTO — ${ticketType}`,
      `Olá ${user}, seja bem-vindo ao seu atendimento privado!

Descreva detalhadamente sua solicitação. Nossa equipe responderá em breve.`
    );
    const row = new ActionRowBuilder().addComponents(
      new ButtonBuilder().setCustomId('btn_ticket_close').setLabel('FECHAR TICKET').setEmoji('🔒').setStyle(ButtonStyle.Danger)
    );
    await ticketChannel.send({ content: `${user}`, embeds: [embed], components: [row] });
    await logEvent(guild, 'TICKET_ABERTO', user.id, null, `Ticket ${ticketType} criado: ${ticketChannel.name} (${ticketChannel.id})`);

    return interaction.editReply({
      embeds: [successEmbed('Ticket criado', `Seu atendimento foi aberto em ${ticketChannel}.`)]
    });
  }

  if (customId === 'btn_ticket_close') {
    await interaction.deferReply({ flags: MessageFlags.Ephemeral });
    const row = new ActionRowBuilder().addComponents(
      new ButtonBuilder().setCustomId('btn_ticket_close_confirm').setLabel('CONFIRMAR FECHAMENTO').setEmoji('✅').setStyle(ButtonStyle.Danger)
    );
    return interaction.editReply({
      embeds: [infoEmbed('Confirmar fechamento', 'Clique abaixo para confirmar o fechamento e salvar o transcript.')],
      components: [row]
    });
  }

  if (customId === 'btn_ticket_close_confirm') {
    await interaction.deferReply({ flags: MessageFlags.Ephemeral });
    const ticket = await db.get(`SELECT * FROM tickets WHERE channel_id = ? AND status = 'OPEN'`, [interaction.channel.id]);
    if (!ticket) {
      return interaction.editReply({ embeds: [errorEmbed('Erro', 'Este canal não é um ticket aberto.')] });
    }

    const msgs = await interaction.channel.messages.fetch({ limit: 50 });
    const transcript = [...msgs.values()]
      .reverse()
      .map(m => `[${m.createdAt.toISOString()}] ${m.author.tag}: ${m.content || '[Embed/Anexo]'}`)
      .join('\n')
      .slice(0, 3500);

    await db.run(
      `UPDATE tickets SET status = 'CLOSED', closed_by = ?, closed_at = CURRENT_TIMESTAMP, transcript = ? WHERE channel_id = ?`,
      [user.id, transcript, interaction.channel.id]
    );

    await logEvent(
      guild,
      'TICKET_FECHADO',
      user.id,
      ticket.user_id,
      `Ticket **${ticket.ticket_type}** fechado por <@${user.id}>.
**Transcript resumido:**
\`\`\`
${transcript.slice(0, 1200)}
\`\`\``
    );

    await interaction.editReply({ embeds: [infoEmbed('Encerrando ticket', 'Transcript salvo. O canal sera removido em 5 segundos.')] });
    await new Promise(resolve => setTimeout(resolve, 5000));
    try {
      await interaction.channel.delete('Ticket encerrado e transcript salvo');
      return interaction.editReply({ embeds: [successEmbed('Ticket encerrado', 'Transcript salvo e canal removido.')] });
    } catch (error) {
      console.error('[Ticket] Falha ao remover canal:', error);
      await db.run("UPDATE tickets SET status = 'OPEN', closed_by = NULL, closed_at = NULL WHERE channel_id = ?", [interaction.channel.id]);
      return interaction.editReply({ content: 'O transcript foi salvo, mas o Discord nao permitiu remover o canal. O ticket voltou a ficar aberto.' });
    }
  }

  // 3. CORPORAÇÕES - SOLICITAR INGRESSO
  if (customId.startsWith('btn_corp_')) {
    const corpId = customId.replace('btn_corp_', '');
    const corp = CORPORATIONS[corpId];
    if (!corp) return interaction.reply({ content: 'Corporação inválida.', flags: MessageFlags.Ephemeral });

    const modal = new ModalBuilder()
      .setCustomId(`modal_corp_${corpId}`)
      .setTitle(`Ingresso — ${corp.id}`);

    modal.addComponents(
      new ActionRowBuilder().addComponents(
        new TextInputBuilder().setCustomId('char_name').setLabel('Nome do personagem').setStyle(TextInputStyle.Short).setRequired(true)
      ),
      new ActionRowBuilder().addComponents(
        new TextInputBuilder().setCustomId('roblox_user').setLabel('Nome de usuário no Roblox').setStyle(TextInputStyle.Short).setRequired(true)
      ),
      new ActionRowBuilder().addComponents(
        new TextInputBuilder().setCustomId('desired_rank').setLabel('Cargo ou patente pretendida').setStyle(TextInputStyle.Short).setRequired(true)
      ),
      new ActionRowBuilder().addComponents(
        new TextInputBuilder().setCustomId('reason').setLabel('Motivo da solicitação').setStyle(TextInputStyle.Paragraph).setRequired(true)
      )
    );
    return interaction.showModal(modal);
  }

  // Aprovar / Recusar solicitação de corporação
  if (customId.startsWith('btn_req_approve_') || customId.startsWith('btn_req_reject_')) {
    const isApprove = customId.startsWith('btn_req_approve_');
    const protocol = customId.replace(isApprove ? 'btn_req_approve_' : 'btn_req_reject_', '');
    const req = await db.get('SELECT * FROM corp_requests WHERE protocol = ?', [protocol]);
    if (!req) return interaction.reply({ content: 'Solicitacao nao encontrada.', flags: MessageFlags.Ephemeral });
    if (req.status !== 'PENDING') return interaction.reply({ content: 'Esta solicitacao ja foi processada: ' + req.status + '.', flags: MessageFlags.Ephemeral });
    const auth = await canManageCorporationMember(member, req.corporation);
    if (!auth.allowed) return interaction.reply({ content: auth.reason, flags: MessageFlags.Ephemeral });

    if (!isApprove) {
      const modal = new ModalBuilder().setCustomId('modal_req_reject_' + protocol).setTitle('Recusar ' + protocol);
      modal.addComponents(new ActionRowBuilder().addComponents(
        new TextInputBuilder().setCustomId('reject_reason').setLabel('Justificativa da recusa').setStyle(TextInputStyle.Paragraph).setRequired(true)
      ));
      return interaction.showModal(modal);
    }

    const corp = CORPORATIONS[req.corporation];
    const rank = resolveCorporationRank(corp, req.desired_rank);
    if (!rank) return interaction.reply({ content: 'A patente solicitada nao existe. Corrija o pedido antes de aprovar.', flags: MessageFlags.Ephemeral });
    const targetMember = await guild.members.fetch(req.user_id).catch(() => null);
    if (!targetMember) return interaction.reply({ content: 'O solicitante nao esta no servidor; a solicitacao continua pendente.', flags: MessageFlags.Ephemeral });
    await interaction.deferReply({ flags: MessageFlags.Ephemeral });
    try {
      await syncCorporationRoles(guild, targetMember, req.corporation, rank);
      await db.run("UPDATE corp_requests SET status = 'APPROVED', reviewed_by = ?, reviewed_at = CURRENT_TIMESTAMP WHERE protocol = ? AND status = 'PENDING'", [user.id, protocol]);
      await db.run(
        'INSERT INTO corp_members (user_id, corporation, rank_name, rank_level) VALUES (?, ?, ?, ?) ON CONFLICT(user_id, corporation) DO UPDATE SET rank_name = excluded.rank_name, rank_level = excluded.rank_level, updated_at = CURRENT_TIMESTAMP',
        [req.user_id, req.corporation, rank.name, rank.level]
      );
      await db.run(
        'INSERT INTO corp_history (user_id, corporation, action, previous_rank, new_rank, reason, executed_by) VALUES (?, ?, ?, ?, ?, ?, ?)',
        [req.user_id, req.corporation, 'INGRESSO_APROVADO', null, rank.name, 'Protocolo ' + protocol, user.id]
      );
      await logEvent(guild, 'SOLICITACAO_APROVADA', user.id, req.user_id, 'Protocolo ' + protocol + ' (' + req.corporation + ') aprovado.');
      targetMember.send({ embeds: [successEmbed('Solicitacao aprovada', 'Voce foi aceito em ' + corp.name + ' como ' + rank.name + '.')] }).catch(error => {
        console.error('[Solicitacao] Nao foi possivel enviar DM ao membro:', error.message);
      });
      await interaction.message.edit({ components: [] }).catch(error => {
        console.error('[Solicitacao] Nao foi possivel remover os botoes da mensagem:', error.message);
      });
      return interaction.editReply({ embeds: [successEmbed('Aprovada', 'Solicitacao ' + protocol + ' aprovada; cargos e vinculo atualizados.')] });
    } catch (error) {
      console.error('[Solicitacao] Falha ao aprovar:', error);
      return interaction.editReply({ content: 'A aprovacao falhou: ' + error.message + '. A solicitacao permanece pendente.' });
    }
  }

  // 4. CORREGEDORIA
  if (customId === 'btn_corr_denunciar') {
    const modal = new ModalBuilder()
      .setCustomId('modal_denuncia')
      .setTitle('Registrar Denúncia — Corregedoria');

    modal.addComponents(
      new ActionRowBuilder().addComponents(
        new TextInputBuilder().setCustomId('accused_name').setLabel('Nome do denunciado').setStyle(TextInputStyle.Short).setRequired(true)
      ),
      new ActionRowBuilder().addComponents(
        new TextInputBuilder().setCustomId('accused_corp').setLabel('Corporação e patente (se conhecida)').setStyle(TextInputStyle.Short).setRequired(false)
      ),
      new ActionRowBuilder().addComponents(
        new TextInputBuilder().setCustomId('occurrence_date').setLabel('Data aproximada da ocorrência').setStyle(TextInputStyle.Short).setRequired(false)
      ),
      new ActionRowBuilder().addComponents(
        new TextInputBuilder().setCustomId('description').setLabel('Descrição detalhada e motivo').setStyle(TextInputStyle.Paragraph).setRequired(true)
      ),
      new ActionRowBuilder().addComponents(
        new TextInputBuilder().setCustomId('evidence').setLabel('Evidências ou links').setStyle(TextInputStyle.Paragraph).setRequired(false)
      )
    );
    return interaction.showModal(modal);
  }

  if (customId === 'btn_corr_acompanhar' || customId === 'btn_corr_protocolo') {
    const modal = new ModalBuilder()
      .setCustomId('modal_corr_consultar')
      .setTitle('Consultar Protocolo');
    modal.addComponents(
      new ActionRowBuilder().addComponents(
        new TextInputBuilder().setCustomId('protocol').setLabel('Digite o número do protocolo').setStyle(TextInputStyle.Short).setRequired(true)
      )
    );
    return interaction.showModal(modal);
  }

  if (customId.startsWith('btn_rep_analyze_') || customId.startsWith('btn_rep_close_')) {
    if (!isCorregedoria(member)) {
      return interaction.reply({ content: '❌ Apenas a Corregedoria autorizada pode gerenciar denúncias.', flags: MessageFlags.Ephemeral });
    }
    const isAnalyze = customId.startsWith('btn_rep_analyze_');
    const protocol = customId.replace(isAnalyze ? 'btn_rep_analyze_' : 'btn_rep_close_', '');
    const newStatus = isAnalyze ? 'EM_ANALISE' : 'CONCLUIDA';

    await db.run(
      `UPDATE reports SET status = ?, assigned_to = ?, updated_at = CURRENT_TIMESTAMP WHERE protocol = ?`,
      [newStatus, user.id, protocol]
    );
    await logEvent(guild, 'CORREGEDORIA_STATUS', user.id, null, `Protocolo ${protocol} marcado como **${newStatus}**.`);
    return interaction.reply({ content: `✅ Denúncia **${protocol}** atualizada para **${newStatus}** por ${user}.`, flags: MessageFlags.Ephemeral });
  }

  // 5. INFLUENCIADORES
  if (customId === 'btn_inf_req') {
    return interaction.reply({
      embeds: [infoEmbed('📋 Requisitos — Influenciador BH CITY', '• Produzir conteúdo relacionado a RP / Roblox / GTA.\n• Respeitar as regras da comunidade.\n• Preencher o formulário oficial com links verificáveis.\n• Não utilizar métodos falsos de indicação.')],
      flags: MessageFlags.Ephemeral
    });
  }

  if (customId === 'btn_inf_apply') {
    const modal = new ModalBuilder()
      .setCustomId('modal_influencer')
      .setTitle('Candidatura — Influenciador BH CITY');

    modal.addComponents(
      new ActionRowBuilder().addComponents(
        new TextInputBuilder().setCustomId('inf_name').setLabel('Seu nome').setStyle(TextInputStyle.Short).setRequired(true)
      ),
      new ActionRowBuilder().addComponents(
        new TextInputBuilder().setCustomId('inf_roblox').setLabel('Usuário do Roblox').setStyle(TextInputStyle.Short).setRequired(true)
      ),
      new ActionRowBuilder().addComponents(
        new TextInputBuilder().setCustomId('inf_platform').setLabel('Plataforma e link do perfil').setStyle(TextInputStyle.Short).setRequired(true)
      ),
      new ActionRowBuilder().addComponents(
        new TextInputBuilder().setCustomId('inf_followers').setLabel('Seguidores aproximados e tipo de conteúdo').setStyle(TextInputStyle.Short).setRequired(true)
      ),
      new ActionRowBuilder().addComponents(
        new TextInputBuilder().setCustomId('inf_reason').setLabel('Motivo da candidatura').setStyle(TextInputStyle.Paragraph).setRequired(true)
      )
    );
    return interaction.showModal(modal);
  }

  if (customId.startsWith('btn_inf_approve_') || customId.startsWith('btn_inf_reject_')) {
    if (!isGlobalAdmin(member)) return interaction.reply({ content: 'Apenas administradores podem decidir candidaturas.', flags: MessageFlags.Ephemeral });
    const isApprove = customId.startsWith('btn_inf_approve_');
    const targetId = customId.replace(isApprove ? 'btn_inf_approve_' : 'btn_inf_reject_', '');
    const inf = await db.get('SELECT * FROM influencers WHERE user_id = ?', [targetId]);
    if (!inf) return interaction.reply({ content: 'Candidatura nao encontrada.', flags: MessageFlags.Ephemeral });
    if (inf.status !== 'PENDING') return interaction.reply({ content: 'Esta candidatura ja foi processada: ' + inf.status + '.', flags: MessageFlags.Ephemeral });

    if (isApprove) {
      const targetMember = await guild.members.fetch(targetId).catch(() => null);
      if (!targetMember) return interaction.reply({ content: 'O candidato nao esta no servidor; a candidatura continua pendente.', flags: MessageFlags.Ephemeral });
      const role = guild.roles.cache.find(r => r.name === '⭐ Influenciador Oficial') || guild.roles.cache.find(r => r.name === '⭐ Influenciador');
      if (!role) return interaction.reply({ content: 'Cargo de influenciador nao configurado. Execute /configurar.', flags: MessageFlags.Ephemeral });
      await interaction.deferReply({ flags: MessageFlags.Ephemeral });
      try {
        await targetMember.roles.add(role, 'Candidatura de influenciador aprovada');
        const code = 'BH-' + inf.name.replace(/[^a-zA-Z0-9]/g, '').toUpperCase().slice(0, 5) + Math.floor(100 + Math.random() * 900);
        await db.run("UPDATE influencers SET status = 'APPROVED', ref_code = ?, joined_at = CURRENT_TIMESTAMP WHERE user_id = ? AND status = 'PENDING'", [code, targetId]);
        await logEvent(guild, 'INFLUENCIADOR_APROVADO', user.id, targetId, 'Codigo: ' + code);
        targetMember.send({ embeds: [successEmbed('Candidatura aprovada', 'Voce foi aceito como Influenciador Oficial BH CITY. Codigo: ' + code)] }).catch(error => {
          console.error('[Influenciador] Falha ao enviar DM:', error.message);
        });
        await interaction.message.edit({ components: [] }).catch(error => {
          console.error('[Influenciador] Falha ao atualizar mensagem de candidatura:', error.message);
        });
        return interaction.editReply({ content: 'Candidatura aprovada; cargo e codigo aplicados: ' + code });
      } catch (error) {
        console.error('[Influenciador] Falha ao aprovar:', error);
        return interaction.editReply({ content: 'A aprovacao falhou: ' + error.message + '. A candidatura permanece pendente.' });
      }
    }

    await db.run("UPDATE influencers SET status = 'REJECTED' WHERE user_id = ? AND status = 'PENDING'", [targetId]);
    await logEvent(guild, 'INFLUENCIADOR_RECUSADO', user.id, targetId, 'Candidatura recusada.');
    await interaction.message.edit({ components: [] }).catch(error => {
      console.error('[Influenciador] Falha ao atualizar mensagem de candidatura:', error.message);
    });
    return interaction.reply({ content: 'Candidatura recusada.', flags: MessageFlags.Ephemeral });
  }

  if (['btn_inf_stats', 'btn_inf_code', 'btn_inf_refs', 'btn_inf_ranking'].includes(customId)) {
    if (customId === 'btn_inf_ranking') {
      const top = await db.all(`SELECT user_id, ref_code, referrals_count FROM influencers WHERE status = 'APPROVED' ORDER BY referrals_count DESC LIMIT 10`);
      const desc = top.length
        ? top.map((r, i) => `**${i + 1}º** <@${r.user_id}> — \`${r.ref_code}\` (**${r.referrals_count}** indicações verificadas)`).join('\n')
        : 'Nenhum influenciador aprovado ainda.';
      return interaction.reply({ embeds: [baseEmbed('🏆 Ranking de Influenciadores', desc)], flags: MessageFlags.Ephemeral });
    }

    const inf = await db.get(`SELECT * FROM influencers WHERE user_id = ?`, [user.id]);
    if (!inf || inf.status !== 'APPROVED') {
      return interaction.reply({ content: '❌ Você não possui um cadastro ativo de influenciador aprovado.', flags: MessageFlags.Ephemeral });
    }
    if (customId === 'btn_inf_code') {
      return interaction.reply({ embeds: [infoEmbed('🎟️ Seu Código de Divulgação', `Seu código individual é: \`${inf.ref_code}\``)], flags: MessageFlags.Ephemeral });
    }
    return interaction.reply({
      embeds: [infoEmbed('📊 Seus Resultados', `Código: \`${inf.ref_code}\`
Indicações verificadas: **${inf.referrals_count}**
Status: **${inf.status}**`)],
      flags: MessageFlags.Ephemeral
    });
  }
}

async function handleModal(interaction) {
  const { customId, guild, user, member } = interaction;
  const db = await getDb();

  // CADASTRO
  if (customId === 'modal_cadastro') {
    await interaction.deferReply({ flags: MessageFlags.Ephemeral });
    const charName = interaction.fields.getTextInputValue('char_name').trim();
    const charAge = interaction.fields.getTextInputValue('char_age').trim();
    const robloxUser = interaction.fields.getTextInputValue('roblox_user').trim();
    const rpExp = interaction.fields.getTextInputValue('rp_exp').trim();
    const charBio = interaction.fields.getTextInputValue('char_bio').trim();

    await db.run(
      `INSERT INTO registrations (user_id, character_name, character_age, roblox_username, rp_experience, character_bio, updated_at)
       VALUES (?, ?, ?, ?, ?, ?, CURRENT_TIMESTAMP)
       ON CONFLICT(user_id) DO UPDATE SET
         character_name = excluded.character_name,
         character_age = excluded.character_age,
         roblox_username = excluded.roblox_username,
         rp_experience = excluded.rp_experience,
         character_bio = excluded.character_bio,
         updated_at = CURRENT_TIMESTAMP`,
      [user.id, charName, charAge, robloxUser, rpExp, charBio]
    );

    const citizenRole = guild.roles.cache.find(r => r.name === '👤 Cidadão');
    const unverifiedRole = guild.roles.cache.find(r => r.name === '🔒 Não Verificado');
    try {
      if (!citizenRole) throw new Error('Cargo de cidadão não encontrado.');
      await member.roles.add(citizenRole, 'Cadastro concluído');
      if (unverifiedRole && member.roles.cache.has(unverifiedRole.id)) {
        await member.roles.remove(unverifiedRole, 'Cadastro concluído');
      }
    } catch (error) {
      console.error(`[Cadastro] Não foi possível liberar acesso para ${user.id}: ${error.message}`);
      return interaction.editReply({
        embeds: [errorEmbed(
          'Cadastro salvo, acesso pendente',
          'Seus dados foram salvos, mas o Discord não conseguiu aplicar o cargo de cidadão. Avise a equipe para conferir a hierarquia e as permissões do bot; o acesso será reparado automaticamente na próxima configuração.'
        )]
      });
    }

    const adminCadChannel = guild.channels.cache.find(c => c.name === '📋・cadastros');
    if (adminCadChannel) {
      await adminCadChannel.send({
        embeds: [baseEmbed('📋 Novo Cadastro / Atualização', `**Usuário:** ${user} (\`${user.id}\`)
**Personagem:** ${charName} (${charAge} anos)
**Roblox:** ${robloxUser}
**Experiência:** ${rpExp}
**Apresentação:** ${charBio}`)]
      }).catch(() => {});
    }

    await logEvent(guild, 'CADASTRO_CONCLUIDO', user.id, user.id, `Personagem: **${charName}** | Roblox: **${robloxUser}**`);
    user.send({ embeds: [successEmbed('Cadastro Concluído — BH CITY RP', `Bem-vindo, **${charName}**! Seu acesso aos canais da comunidade foi liberado.`)] }).catch(() => {});

    return interaction.editReply({
      embeds: [successEmbed('Cadastro concluído!', `Seus dados foram salvos e o cargo **👤 Cidadão** foi liberado automaticamente.`)]
    });
  }

  // CORPORAÇÃO - ENVIO
  if (customId.startsWith('modal_corp_')) {
    await interaction.deferReply({ flags: MessageFlags.Ephemeral });
    const corpId = customId.replace('modal_corp_', '');
    const corp = CORPORATIONS[corpId];
    const charName = interaction.fields.getTextInputValue('char_name').trim();
    const robloxUser = interaction.fields.getTextInputValue('roblox_user').trim();
    const desiredRank = interaction.fields.getTextInputValue('desired_rank').trim();
    const reason = interaction.fields.getTextInputValue('reason').trim();
    const protocol = generateProtocol(corpId);

    await db.run(
      `INSERT INTO corp_requests (protocol, user_id, character_name, roblox_username, corporation, desired_rank, reason)
       VALUES (?, ?, ?, ?, ?, ?, ?)`,
      [protocol, user.id, charName, robloxUser, corpId, desiredRank, reason]
    );

    const adminChannel = guild.channels.cache.find(c => c.name === '📂・solicitações-de-cargos')
      || guild.channels.cache.find(c => c.name === '📋・solicitações-corporacoes');

    if (adminChannel) {
      const embed = baseEmbed(
        `📂 Solicitação de Ingresso — ${corp.id}`,
        `**Protocolo:** \`${protocol}\`
**Usuário:** ${user}
**Personagem:** ${charName}
**Roblox:** ${robloxUser}
**Patente pretendida:** ${desiredRank}
**Motivo:** ${reason}`
      );
      const row = new ActionRowBuilder().addComponents(
        new ButtonBuilder().setCustomId(`btn_req_approve_${protocol}`).setLabel('Aprovar').setEmoji('✅').setStyle(ButtonStyle.Success),
        new ButtonBuilder().setCustomId(`btn_req_reject_${protocol}`).setLabel('Recusar').setEmoji('❌').setStyle(ButtonStyle.Danger)
      );
      await adminChannel.send({ embeds: [embed], components: [row] });
    }

    await logEvent(guild, 'SOLICITACAO_CRIADA', user.id, null, `Protocolo ${protocol} para **${corpId}** (${desiredRank}).`);
    return interaction.editReply({
      embeds: [successEmbed('Solicitação registrada!', `Protocolo: \`${protocol}\`
Sua solicitação foi enviada para a administração da **${corp.id}**.`)]
    });
  }

  // RECUSA DE SOLICITAÇÃO
  if (customId.startsWith('modal_req_reject_')) {
    await interaction.deferReply({ flags: MessageFlags.Ephemeral });
    const protocol = customId.replace('modal_req_reject_', '');
    const reason = interaction.fields.getTextInputValue('reject_reason').trim();
    const req = await db.get(`SELECT * FROM corp_requests WHERE protocol = ?`, [protocol]);
    if (!req) return interaction.editReply({ content: 'Solicitação não encontrada.' });
    if (req.status !== 'PENDING') return interaction.editReply({ content: 'Esta solicitacao ja foi processada: ' + req.status + '.' });
    const auth = await canManageCorporationMember(member, req.corporation);
    if (!auth.allowed) return interaction.editReply({ content: auth.reason });

    await db.run(
      `UPDATE corp_requests SET status = 'REJECTED', reviewed_by = ?, review_note = ?, reviewed_at = CURRENT_TIMESTAMP WHERE protocol = ?`,
      [user.id, reason, protocol]
    );
    const targetMember = await guild.members.fetch(req.user_id).catch(() => null);
    if (targetMember) {
      targetMember.send({
        embeds: [errorEmbed('Solicitação Recusada', `Sua solicitação \`${protocol}\` (${req.corporation}) foi recusada.
**Justificativa:** ${reason}`)]
      }).catch(() => {});
    }
    await logEvent(guild, 'SOLICITACAO_RECUSADA', user.id, req.user_id, `Protocolo ${protocol} recusado. Motivo: ${reason}`);
    return interaction.editReply({ embeds: [successEmbed('Recusada', `Solicitação \`${protocol}\` recusada com sucesso.`)] });
  }

  // CORREGEDORIA - DENÚNCIA
  if (customId === 'modal_denuncia') {
    await interaction.deferReply({ flags: MessageFlags.Ephemeral });
    const accusedName = interaction.fields.getTextInputValue('accused_name').trim();
    const accusedCorp = interaction.fields.getTextInputValue('accused_corp').trim();
    const occDate = interaction.fields.getTextInputValue('occurrence_date').trim();
    const description = interaction.fields.getTextInputValue('description').trim();
    const evidence = interaction.fields.getTextInputValue('evidence').trim();
    const protocol = generateProtocol('CORR');

    await db.run(
      `INSERT INTO reports (protocol, reporter_id, reporter_name, accused_name, accused_corp, occurrence_date, description, evidence)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?)`,
      [protocol, user.id, user.tag, accusedName, accusedCorp || null, occDate || null, description, evidence || null]
    );

    const ch = guild.channels.cache.find(c => c.name === '📂・denúncias-recebidas');
    if (ch) {
      const embed = baseEmbed(
        `⚖️ Nova Denúncia — ${protocol}`,
        `**Denunciado:** ${accusedName}
**Corporação/Patente:** ${accusedCorp || 'Não informado'}
**Data aprox.:** ${occDate || 'Não informada'}
**Descrição:** ${description}
**Evidências:** ${evidence || 'Nenhuma'}`,
        0xE74C3C
      );
      const row = new ActionRowBuilder().addComponents(
        new ButtonBuilder().setCustomId(`btn_rep_analyze_${protocol}`).setLabel('Marcar em análise').setEmoji('🔍').setStyle(ButtonStyle.Primary),
        new ButtonBuilder().setCustomId(`btn_rep_close_${protocol}`).setLabel('Concluir').setEmoji('✅').setStyle(ButtonStyle.Success)
      );
      await ch.send({ embeds: [embed], components: [row] });
    }

    await logEvent(guild, 'DENUNCIA_REGISTRADA', user.id, null, `Protocolo ${protocol} registrado contra **${accusedName}**.`);
    return interaction.editReply({
      embeds: [successEmbed('Denúncia registrada', `Protocolo exclusivo: \`${protocol}\`
Guarde este protocolo para acompanhamento.`)]
    });
  }

  // CORREGEDORIA - CONSULTA PROTOCOLO
  if (customId === 'modal_corr_consultar') {
    const protocol = interaction.fields.getTextInputValue('protocol').trim().toUpperCase();
    const rep = await db.get(`SELECT * FROM reports WHERE protocol = ?`, [protocol]);
    if (!rep) return interaction.reply({ content: '❌ Protocolo não encontrado.', flags: MessageFlags.Ephemeral });
    if (rep.reporter_id !== user.id && !isCorregedoria(member)) {
      return interaction.reply({ content: '❌ Você não tem permissão para visualizar esta denúncia.', flags: MessageFlags.Ephemeral });
    }
    return interaction.reply({
      embeds: [infoEmbed(`Protocolo ${rep.protocol}`, `**Status:** ${rep.status}
**Denunciado:** ${rep.accused_name}
**Registrado em:** ${rep.created_at}`)],
      flags: MessageFlags.Ephemeral
    });
  }

  // INFLUENCIADOR - CANDIDATURA
  if (customId === 'modal_influencer') {
    await interaction.deferReply({ flags: MessageFlags.Ephemeral });
    const name = interaction.fields.getTextInputValue('inf_name').trim();
    const roblox = interaction.fields.getTextInputValue('inf_roblox').trim();
    const platform = interaction.fields.getTextInputValue('inf_platform').trim();
    const followers = interaction.fields.getTextInputValue('inf_followers').trim();
    const reason = interaction.fields.getTextInputValue('inf_reason').trim();
    const protocol = generateProtocol('INF');

    await db.run(
      `INSERT INTO influencers (user_id, name, discord_tag, roblox_username, platform, profile_link, followers, content_type, reason, protocol, status)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 'PENDING')
       ON CONFLICT(user_id) DO UPDATE SET
         name = excluded.name, roblox_username = excluded.roblox_username, platform = excluded.platform,
         followers = excluded.followers, reason = excluded.reason, protocol = excluded.protocol, status = 'PENDING'`,
      [user.id, name, user.tag, roblox, platform, platform, followers, followers, reason, protocol]
    );

    const adminCh = guild.channels.cache.find(c => c.name === '📊・painel-administrativo')
      || guild.channels.cache.find(c => c.name === '📝・candidatura-influencer');
    if (adminCh) {
      const embed = baseEmbed(
        `⭐ Nova Candidatura de Influenciador — ${protocol}`,
        `**Candidato:** ${user}
**Nome:** ${name}
**Roblox:** ${roblox}
**Plataforma/Link:** ${platform}
**Seguidores/Conteúdo:** ${followers}
**Motivo:** ${reason}`
      );
      const row = new ActionRowBuilder().addComponents(
        new ButtonBuilder().setCustomId(`btn_inf_approve_${user.id}`).setLabel('Aprovar').setEmoji('✅').setStyle(ButtonStyle.Success),
        new ButtonBuilder().setCustomId(`btn_inf_reject_${user.id}`).setLabel('Recusar').setEmoji('❌').setStyle(ButtonStyle.Danger)
      );
      await adminCh.send({ embeds: [embed], components: [row] });
    }

    return interaction.editReply({
      embeds: [successEmbed('Candidatura enviada!', `Protocolo: \`${protocol}\`
Aguarde a análise da nossa equipe.`)]
    });
  }
}

async function handleSlashCommand(interaction) {
  const { commandName, guild, user, member } = interaction;
  const db = await getDb();

  if (commandName === 'ping') {
    return interaction.reply({
      embeds: [infoEmbed('Pong! 🏓', `Latência da API: **${interaction.client.ws.ping}ms**`)],
      flags: MessageFlags.Ephemeral
    });
  }

  if (commandName === 'resetar-servidor') {
    if (interaction.user.id !== interaction.guild.ownerId) {
      return interaction.reply({
        content: '❌ Apenas o **Dono do Servidor** pode executar o reset total.',
        flags: MessageFlags.Ephemeral
      });
    }
    const recriar = true;
    const row = new ActionRowBuilder().addComponents(
      new ButtonBuilder()
        .setCustomId(recriar ? 'btn_reset_confirm_rebuild' : 'btn_reset_confirm_yes')
        .setLabel(recriar ? 'SIM, APAGAR TUDO E RECRIAR' : 'SIM, APAGAR TUDO')
        .setEmoji('⚠️')
        .setStyle(ButtonStyle.Danger),
      new ButtonBuilder()
        .setCustomId('btn_reset_confirm_cancel')
        .setLabel('CANCELAR')
        .setStyle(ButtonStyle.Secondary)
    );
    return interaction.reply({
      embeds: [
        errorEmbed(
          '⚠️ CONFIRMAÇÃO DE RESET TOTAL',
          `Esta ação é **IRREVERSÍVEL** e vai apagar:
• Todos os canais e categorias existentes
• Todos os cargos abaixo do cargo do bot
• Os vínculos de painéis antigos no banco

Modo selecionado: **${recriar ? 'Apagar tudo e recriar a estrutura do BH CITY RP' : 'Apenas apagar tudo (deixar o servidor zerado)'}**`
        )
      ],
      components: [row],
      flags: MessageFlags.Ephemeral
    });
  }

  if (commandName === 'configurar' || commandName === 'painel') {
    if (!isGlobalAdmin(member)) {
      return interaction.reply({ content: 'Sem permissao para executar este comando.', flags: MessageFlags.Ephemeral });
    }
    await interaction.deferReply({ flags: MessageFlags.Ephemeral });
    try {
      const res = await runFullSetup(guild, progress => interaction.editReply({ content: progress }).catch(error => {
        console.error('[Configurar] Falha ao atualizar progresso:', error.message);
      }));
      await logEvent(guild, 'CONFIGURACAO', user.id, null, 'Estrutura verificada/atualizada (' + res.rolesCount + ' cargos, ' + res.channelsCount + ' canais).');
      return interaction.editReply({
        content: null,
        embeds: [successEmbed('Configuracao concluida!',
          'Cargos gerenciados: **' + res.rolesCount + '**\n' +
          'Canais verificados: **' + res.channelsCount + '**\n' +
          'Acessos restaurados: **' + res.restored + '**\n' +
          'Falhas ao restaurar acesso: **' + res.failed + '**')]
      });
    } catch (error) {
      console.error('[Configurar] Setup failed:', error);
      return interaction.editReply({ content: 'Configuracao nao terminou: ' + error.message + '. Confira os logs do Railway.' });
    }
  }

  if (commandName === 'relatorio') {
    if (!isGlobalAdmin(member)) return interaction.reply({ content: '❌ Sem permissão.', flags: MessageFlags.Ephemeral });
    const cads = await db.get(`SELECT COUNT(*) as total FROM registrations`);
    const tks = await db.get(`SELECT COUNT(*) as total FROM tickets`);
    const reqs = await db.get(`SELECT COUNT(*) as total FROM corp_requests`);
    const reps = await db.get(`SELECT COUNT(*) as total FROM reports`);
    return interaction.reply({
      embeds: [baseEmbed('📈 Relatório Geral — BH CITY RP', `• Cadastros concluídos: **${cads.total}**
• Tickets registrados: **${tks.total}**
• Solicitações de corporação: **${reqs.total}**
• Denúncias na corregedoria: **${reps.total}**`)],
      flags: MessageFlags.Ephemeral
    });
  }

  if (['promover', 'rebaixar', 'remover-corporacao'].includes(commandName)) {
    const target = interaction.options.getUser('usuario');
    const corpId = interaction.options.getString('corporacao');
    const reason = interaction.options.getString('justificativa');
    const auth = await canManageCorporationMember(member, corpId, target.id);
    if (!auth.allowed) return interaction.reply({ content: auth.reason, flags: MessageFlags.Ephemeral });

    const corp = CORPORATIONS[corpId];
    const targetMember = await guild.members.fetch(target.id).catch(() => null);
    if (!targetMember) return interaction.reply({ content: 'O usuario precisa estar no servidor para alterar os cargos.', flags: MessageFlags.Ephemeral });

    if (commandName === 'remover-corporacao') {
      await syncCorporationRoles(guild, targetMember, corpId);
      const prev = await db.get('SELECT * FROM corp_members WHERE user_id = ? AND corporation = ?', [target.id, corpId]);
      await db.run('DELETE FROM corp_members WHERE user_id = ? AND corporation = ?', [target.id, corpId]);
      await db.run(
        "INSERT INTO corp_history (user_id, corporation, action, previous_rank, reason, executed_by) VALUES (?, ?, 'REMOCAO', ?, ?, ?)",
        [target.id, corpId, prev?.rank_name || null, reason, user.id]
      );
      await logEvent(guild, 'CORPORACAO_REMOCAO', user.id, target.id, 'Removido de ' + corpId + '. Motivo: ' + reason);
      return interaction.reply({ embeds: [successEmbed('Membro removido', target.toString() + ' removido da ' + corpId + '.')], flags: MessageFlags.Ephemeral });
    }

    const newRankText = interaction.options.getString('patente');
    const matchedRank = resolveCorporationRank(corp, newRankText);
    if (!matchedRank) return interaction.reply({ content: 'Patente invalida. Informe o nome exato de uma patente da hierarquia.', flags: MessageFlags.Ephemeral });
    const prev = await db.get('SELECT * FROM corp_members WHERE user_id = ? AND corporation = ?', [target.id, corpId]);
    if (!prev) return interaction.reply({ content: 'Esse usuario ainda nao possui vinculo com a corporacao. Use /corporacao adicionar.', flags: MessageFlags.Ephemeral });
    if (commandName === 'promover' && matchedRank.level <= prev.rank_level) {
      return interaction.reply({ content: 'A patente escolhida precisa ser superior a patente atual.', flags: MessageFlags.Ephemeral });
    }
    if (commandName === 'rebaixar' && matchedRank.level >= prev.rank_level) {
      return interaction.reply({ content: 'A patente escolhida precisa ser inferior a patente atual.', flags: MessageFlags.Ephemeral });
    }
    const authRank = await canManageCorporationMember(member, corpId, target.id, matchedRank.level);
    if (!authRank.allowed) return interaction.reply({ content: authRank.reason, flags: MessageFlags.Ephemeral });

    await syncCorporationRoles(guild, targetMember, corpId, matchedRank);
    await db.run(
      'UPDATE corp_members SET rank_name = ?, rank_level = ?, updated_at = CURRENT_TIMESTAMP WHERE user_id = ? AND corporation = ?',
      [matchedRank.name, matchedRank.level, target.id, corpId]
    );
    await db.run(
      'INSERT INTO corp_history (user_id, corporation, action, previous_rank, new_rank, reason, executed_by) VALUES (?, ?, ?, ?, ?, ?, ?)',
      [target.id, corpId, commandName.toUpperCase(), prev.rank_name, matchedRank.name, reason, user.id]
    );
    await logEvent(guild, commandName.toUpperCase(), user.id, target.id, corpId + ': ' + prev.rank_name + ' -> ' + matchedRank.name + ' | ' + reason);
    return interaction.reply({ embeds: [successEmbed('Hierarquia atualizada', target.toString() + ' agora e ' + matchedRank.name + ' na ' + corpId + '.')], flags: MessageFlags.Ephemeral });
  }

  if (commandName === 'consultar-hierarquia') {
    const corpId = interaction.options.getString('corporacao');
    const corp = CORPORATIONS[corpId];
    const list = corp.ranks.map(r => `• **${r.name}** (Nível ${r.level})`).join('\n');
    return interaction.reply({
      embeds: [baseEmbed(`${corp.emoji} Hierarquia — ${corp.name}`, list)],
      flags: MessageFlags.Ephemeral
    });
  }

  if (commandName === 'historico-disciplinar') {
    if (!isGlobalAdmin(member)) return interaction.reply({ content: 'Somente a administracao global pode consultar historico disciplinar.', flags: MessageFlags.Ephemeral });
    const target = interaction.options.getUser('usuario');
    const rows = await db.all('SELECT * FROM corp_history WHERE user_id = ? ORDER BY created_at DESC LIMIT 10', [target.id]);
    const desc = rows.length
      ? rows.map(r => '- [' + r.corporation + '] ' + r.action + ' - ' + (r.new_rank || '') + ' (' + (r.reason || 'Sem motivo') + ')').join('\n')
      : 'Nenhum registro encontrado para este usuario.';
    return interaction.reply({ embeds: [baseEmbed('Historico disciplinar - ' + target.tag, desc)], flags: MessageFlags.Ephemeral });
  }

  if (commandName === 'cadastro') {
    const sub = interaction.options.getSubcommand();
    const target = interaction.options.getUser('usuario');
    if (sub === 'consultar') {
      if (target.id !== user.id && !isGlobalAdmin(member)) return interaction.reply({ content: 'Voce so pode consultar o proprio cadastro.', flags: MessageFlags.Ephemeral });
      const reg = await db.get(`SELECT * FROM registrations WHERE user_id = ?`, [target.id]);
      if (!reg) return interaction.reply({ content: 'Cadastro não encontrado.', flags: MessageFlags.Ephemeral });
      return interaction.reply({
        embeds: [infoEmbed(`Cadastro — ${target.tag}`, `**Personagem:** ${reg.character_name} (${reg.character_age})
**Roblox:** ${reg.roblox_username}
**Experiência:** ${reg.rp_experience}
**Bio:** ${reg.character_bio}`)],
        flags: MessageFlags.Ephemeral
      });
    }
    if (!isGlobalAdmin(member)) return interaction.reply({ content: '❌ Sem permissão.', flags: MessageFlags.Ephemeral });
    const newName = interaction.options.getString('nome_personagem');
    const newRoblox = interaction.options.getString('roblox');
    if (newName) await db.run(`UPDATE registrations SET character_name = ?, updated_at = CURRENT_TIMESTAMP WHERE user_id = ?`, [newName, target.id]);
    if (newRoblox) await db.run(`UPDATE registrations SET roblox_username = ?, updated_at = CURRENT_TIMESTAMP WHERE user_id = ?`, [newRoblox, target.id]);
    return interaction.reply({ embeds: [successEmbed('Cadastro atualizado', `Dados de ${target} atualizados.`)], flags: MessageFlags.Ephemeral });
  }

  if (commandName === 'ticket') {
    const sub = interaction.options.getSubcommand();
    if (sub === 'adicionar') {
      const target = interaction.options.getUser('usuario');
      const ticket = await db.get("SELECT * FROM tickets WHERE channel_id = ? AND status = 'OPEN'", [interaction.channel.id]);
      if (!ticket) return interaction.reply({ content: 'Este comando so funciona dentro de um ticket aberto.', flags: MessageFlags.Ephemeral });
      if (ticket.user_id !== user.id && !isGlobalAdmin(member)) {
        return interaction.reply({ content: 'Somente o dono do ticket ou a administracao pode adicionar participantes.', flags: MessageFlags.Ephemeral });
      }
      await interaction.channel.permissionOverwrites.edit(target.id, { ViewChannel: true, SendMessages: true, ReadMessageHistory: true });
      return interaction.reply({ content: target.toString() + ' adicionado ao ticket.', flags: MessageFlags.Ephemeral });
    }
    if (sub === 'fechar') {
      return interaction.reply({ content: 'Use o botao FECHAR TICKET no canal de atendimento.', flags: MessageFlags.Ephemeral });
    }
  }

  if (commandName === 'solicitacao') {
    const sub = interaction.options.getSubcommand();
    const protocol = interaction.options.getString('protocolo').trim().toUpperCase();
    const req = await db.get('SELECT * FROM corp_requests WHERE protocol = ?', [protocol]);
    if (!req) return interaction.reply({ content: 'Solicitacao nao encontrada.', flags: MessageFlags.Ephemeral });

    if (sub === 'consultar') {
      const auth = await canManageCorporationMember(member, req.corporation);
      if (user.id !== req.user_id && !isGlobalAdmin(member) && !auth.allowed) {
        return interaction.reply({ content: 'Voce nao pode consultar esta solicitacao.', flags: MessageFlags.Ephemeral });
      }
      return interaction.reply({
        embeds: [infoEmbed('Solicitacao ' + req.protocol,
          '**Usuario:** <@' + req.user_id + '>\n**Corporacao:** ' + req.corporation + '\n**Patente:** ' + req.desired_rank + '\n**Status:** ' + req.status)],
        flags: MessageFlags.Ephemeral
      });
    }

    const auth = await canManageCorporationMember(member, req.corporation);
    if (!auth.allowed) return interaction.reply({ content: auth.reason, flags: MessageFlags.Ephemeral });
    if (req.status !== 'PENDING') return interaction.reply({ content: 'Esta solicitacao ja foi processada: ' + req.status + '.', flags: MessageFlags.Ephemeral });

    if (sub === 'aprovar') {
      const corp = CORPORATIONS[req.corporation];
      const rank = resolveCorporationRank(corp, req.desired_rank);
      if (!rank) return interaction.reply({ content: 'A patente solicitada nao existe na hierarquia. Corrija o pedido ou aprove pelo painel.', flags: MessageFlags.Ephemeral });
      const targetMember = await guild.members.fetch(req.user_id).catch(() => null);
      if (!targetMember) return interaction.reply({ content: 'O solicitante nao esta mais no servidor; a solicitacao continua pendente.', flags: MessageFlags.Ephemeral });
      await syncCorporationRoles(guild, targetMember, req.corporation, rank);
      await db.run("UPDATE corp_requests SET status = 'APPROVED', reviewed_by = ?, reviewed_at = CURRENT_TIMESTAMP WHERE protocol = ? AND status = 'PENDING'", [user.id, protocol]);
      await db.run(
        'INSERT INTO corp_members (user_id, corporation, rank_name, rank_level) VALUES (?, ?, ?, ?) ON CONFLICT(user_id, corporation) DO UPDATE SET rank_name = excluded.rank_name, rank_level = excluded.rank_level, updated_at = CURRENT_TIMESTAMP',
        [req.user_id, req.corporation, rank.name, rank.level]
      );
      await db.run(
        'INSERT INTO corp_history (user_id, corporation, action, previous_rank, new_rank, reason, executed_by) VALUES (?, ?, ?, ?, ?, ?, ?)',
        [req.user_id, req.corporation, 'INGRESSO_APROVADO', null, rank.name, 'Protocolo ' + protocol, user.id]
      );
      await logEvent(guild, 'SOLICITACAO_APROVADA', user.id, req.user_id, 'Protocolo ' + protocol + ' (' + req.corporation + ') aprovado.');
      return interaction.reply({ embeds: [successEmbed('Aprovada', 'Solicitacao ' + protocol + ' aprovada e cargos aplicados.')], flags: MessageFlags.Ephemeral });
    }

    if (sub === 'recusar') {
      const reason = interaction.options.getString('motivo');
      await db.run("UPDATE corp_requests SET status = 'REJECTED', reviewed_by = ?, review_note = ?, reviewed_at = CURRENT_TIMESTAMP WHERE protocol = ? AND status = 'PENDING'", [user.id, reason, protocol]);
      await logEvent(guild, 'SOLICITACAO_RECUSADA', user.id, req.user_id, 'Protocolo ' + protocol + ' recusado. Motivo: ' + reason);
      return interaction.reply({ embeds: [successEmbed('Recusada', 'Solicitacao ' + protocol + ' recusada.')], flags: MessageFlags.Ephemeral });
    }
  }

  if (commandName === 'corporacao') {
    const sub = interaction.options.getSubcommand();
    const target = interaction.options.getUser('usuario');
    const corpId = interaction.options.getString('corporacao');
    const motivo = interaction.options.getString('motivo');
    const auth = await canManageCorporationMember(member, corpId, target.id);
    if (!auth.allowed) return interaction.reply({ content: auth.reason, flags: MessageFlags.Ephemeral });
    const corp = CORPORATIONS[corpId];
    const targetMember = await guild.members.fetch(target.id).catch(() => null);
    if (!targetMember) return interaction.reply({ content: 'O usuario precisa estar no servidor para alterar os cargos.', flags: MessageFlags.Ephemeral });

    if (sub === 'adicionar') {
      const rank = resolveCorporationRank(corp, interaction.options.getString('patente'));
      if (!rank) return interaction.reply({ content: 'Patente invalida. Informe o nome exato de uma patente da hierarquia.', flags: MessageFlags.Ephemeral });
      const rankAuth = await canManageCorporationMember(member, corpId, target.id, rank.level);
      if (!rankAuth.allowed) return interaction.reply({ content: rankAuth.reason, flags: MessageFlags.Ephemeral });
      await syncCorporationRoles(guild, targetMember, corpId, rank);
      const previous = await db.get('SELECT * FROM corp_members WHERE user_id = ? AND corporation = ?', [target.id, corpId]);
      await db.run(
        'INSERT INTO corp_members (user_id, corporation, rank_name, rank_level) VALUES (?, ?, ?, ?) ON CONFLICT(user_id, corporation) DO UPDATE SET rank_name = excluded.rank_name, rank_level = excluded.rank_level, updated_at = CURRENT_TIMESTAMP',
        [target.id, corpId, rank.name, rank.level]
      );
      await db.run(
        'INSERT INTO corp_history (user_id, corporation, action, previous_rank, new_rank, reason, executed_by) VALUES (?, ?, ?, ?, ?, ?, ?)',
        [target.id, corpId, previous ? 'PATENTE_ATUALIZADA' : 'INGRESSO_ADICIONADO', previous?.rank_name || null, rank.name, motivo, user.id]
      );
      await logEvent(guild, 'CORPORACAO_ADD', user.id, target.id, corpId + ' - ' + rank.name + ' | ' + motivo);
      return interaction.reply({ embeds: [successEmbed('Adicionado', target.toString() + ' adicionado a ' + corpId + ' como ' + rank.name + '.')], flags: MessageFlags.Ephemeral });
    }

    if (sub === 'remover') {
      await syncCorporationRoles(guild, targetMember, corpId);
      const previous = await db.get('SELECT * FROM corp_members WHERE user_id = ? AND corporation = ?', [target.id, corpId]);
      await db.run('DELETE FROM corp_members WHERE user_id = ? AND corporation = ?', [target.id, corpId]);
      await db.run(
        'INSERT INTO corp_history (user_id, corporation, action, previous_rank, reason, executed_by) VALUES (?, ?, ?, ?, ?, ?)',
        [target.id, corpId, 'REMOCAO', previous?.rank_name || null, motivo, user.id]
      );
      await logEvent(guild, 'CORPORACAO_REMOVE', user.id, target.id, corpId + ' | ' + motivo);
      return interaction.reply({ embeds: [successEmbed('Removido', target.toString() + ' removido de ' + corpId + '.')], flags: MessageFlags.Ephemeral });
    }
  }

  if (commandName === 'transferir') {
    if (!isGlobalAdmin(member)) return interaction.reply({ content: 'Somente a administracao global pode transferir entre corporacoes.', flags: MessageFlags.Ephemeral });
    const target = interaction.options.getUser('usuario');
    const sourceId = interaction.options.getString('origem');
    const destinationId = interaction.options.getString('destino');
    const reason = interaction.options.getString('justificativa');
    if (sourceId === destinationId) return interaction.reply({ content: 'Escolha corporacoes diferentes para a transferencia.', flags: MessageFlags.Ephemeral });
    const destination = CORPORATIONS[destinationId];
    const rank = resolveCorporationRank(destination, interaction.options.getString('patente'));
    if (!rank) return interaction.reply({ content: 'Patente invalida para a corporacao de destino.', flags: MessageFlags.Ephemeral });
    const sourceRecord = await db.get('SELECT * FROM corp_members WHERE user_id = ? AND corporation = ?', [target.id, sourceId]);
    if (!sourceRecord) return interaction.reply({ content: 'O usuario nao tem vinculo com a corporacao de origem.', flags: MessageFlags.Ephemeral });
    const targetMember = await guild.members.fetch(target.id).catch(() => null);
    if (!targetMember) return interaction.reply({ content: 'O usuario precisa estar no servidor para receber os cargos.', flags: MessageFlags.Ephemeral });
    const source = CORPORATIONS[sourceId];
    const managedNames = [source.mainRole, ...source.ranks.map(item => item.name), ...source.units, destination.mainRole, ...destination.ranks.map(item => item.name), ...destination.units];
    const managedRoles = guild.roles.cache.filter(role => managedNames.includes(role.name));
    const destinationMainRole = managedRoles.find(role => role.name === destination.mainRole);
    const destinationRankRole = managedRoles.find(role => role.name === rank.name);
    if (!destinationMainRole || !destinationRankRole) return interaction.reply({ content: 'Os cargos de destino nao estao configurados. Execute /configurar.', flags: MessageFlags.Ephemeral });
    const preservedRoleIds = targetMember.roles.cache.filter(role => role.id !== guild.id && !managedRoles.has(role.id)).map(role => role.id);
    await targetMember.roles.set([...new Set([...preservedRoleIds, destinationMainRole.id, destinationRankRole.id])], 'Transferencia de corporacao autorizada');
    await db.run('DELETE FROM corp_members WHERE user_id = ? AND corporation = ?', [target.id, sourceId]);
    await db.run(
      'INSERT INTO corp_members (user_id, corporation, rank_name, rank_level) VALUES (?, ?, ?, ?) ON CONFLICT(user_id, corporation) DO UPDATE SET rank_name = excluded.rank_name, rank_level = excluded.rank_level, updated_at = CURRENT_TIMESTAMP',
      [target.id, destinationId, rank.name, rank.level]
    );
    await db.run(
      'INSERT INTO corp_history (user_id, corporation, action, previous_rank, new_rank, reason, executed_by) VALUES (?, ?, ?, ?, ?, ?, ?)',
      [target.id, sourceId, 'TRANSFERENCIA_SAIDA', sourceRecord.rank_name, null, reason, user.id]
    );
    await db.run(
      'INSERT INTO corp_history (user_id, corporation, action, previous_rank, new_rank, reason, executed_by) VALUES (?, ?, ?, ?, ?, ?, ?)',
      [target.id, destinationId, 'TRANSFERENCIA_ENTRADA', null, rank.name, reason, user.id]
    );
    await logEvent(guild, 'TRANSFERENCIA', user.id, target.id, sourceId + ' -> ' + destinationId + ' como ' + rank.name + '. ' + reason);
    return interaction.reply({ embeds: [successEmbed('Transferencia concluida', target.toString() + ' transferido para ' + destinationId + ' como ' + rank.name + '.')], flags: MessageFlags.Ephemeral });
  }
}

module.exports = { handleButton, handleModal, handleSlashCommand };
