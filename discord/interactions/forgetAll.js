import { ActionRowBuilder, ButtonBuilder, ButtonStyle } from "discord.js";
import { s } from "../../misc/languages.js";
import { deleteWholeUser, readUserJson } from "../../valorant/accountSwitcher.js";

const pending = new Map();
const accountIds = id => readUserJson(id)?.accounts.map(account => account.puuid);

export async function requestForgetAll(interaction) {
    const id = interaction.user.id;
    const accounts = accountIds(id);
    const info = s(interaction).info;
    const request = { accounts, key: interaction.id, expires: Date.now() + 60_000 };
    pending.set(id, request);
    setTimeout(() => {
        if (pending.get(id) === request) pending.delete(id);
    }, 60_000).unref();

    const button = (action, label, style) => new ButtonBuilder()
        .setCustomId(`forget-all/${action}/${interaction.id}`).setLabel(label).setStyle(style);
    return interaction.reply({
        ephemeral: true,
        content: info.FORGET_PROMPT.f({n: accounts.length}),
        components: [new ActionRowBuilder().addComponents(
            button("cancel", info.FORGET_CANCEL, ButtonStyle.Secondary),
            button("confirm", info.FORGET_CONFIRM, ButtonStyle.Danger)
        )]
    });
}

export async function handleForgetAll(interaction) {
    const id = interaction.user.id;
    const [, action, key] = interaction.customId.split("/");
    const request = pending.get(id);
    const info = s(interaction).info;
    if (!request || request.key !== key || Date.now() >= request.expires ||
        JSON.stringify(accountIds(id)) !== JSON.stringify(request.accounts)) {
        return interaction.reply({ ephemeral: true, content: info.FORGET_EXPIRED });
    }
    pending.delete(id);
    const confirmed = action === "confirm";
    if (confirmed) deleteWholeUser(id);
    return interaction.update({
        content: confirmed ? info.ACCOUNT_DELETED : info.FORGET_CANCELLED,
        components: []
    });
}
