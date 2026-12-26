import { basicEmbed } from "../embed.js";
import { s } from "../../misc/languages.js";
import { logFailure } from "../../misc/operationStatus.js";

export const handleError = async (error, interaction) => {
    logFailure("Discord interaction", error);
    try {
        const embed = basicEmbed(s(interaction).error.TRY_AGAIN);
        const payload = { embeds: [embed], ephemeral: true };
        if (interaction.deferred || interaction.replied) await interaction.followUp(payload);
        else await interaction.reply(payload);
    } catch (replyError) {
        logFailure("Discord error reply", replyError);
    }
};
