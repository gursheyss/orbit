import { formatNumber } from "@earendil-works/pi-roam/v1";
import { acpPlugin } from "../plugin.ts";

export const messages = acpPlugin.messages({
	en: {
		tickConfigure: "Configure",
		tickReport: "Report its limits",
		agentKind: "Orbit ACP",
		makeIntro:
			"Use the official agent on this Mac. Native tools stay available; Pi tools are scoped to the current conversation.",
		needs: (command: string) =>
			`Uses the \`${command}\` command on the selected machine, with the login it already has.`,
		adding: (name: string) => `Asking ${name} for its models. The first time can take a minute or two.`,
		addedAlready: (name: string) =>
			`${name} is added already: pick its models in any chat. Add it again only to use it in another mode.`,
		readyToUse: (name: string) =>
			`${name} is ready. Start a chat, choose a folder, then pick one of its models below the message field.`,
		startChat: "Start a chat",
		models: "Models",
		mode: "Mode",
		running: (title: string) => title,
		step: "Worked",
		used: (count: number, place: "first" | "later") =>
			`${place === "first" ? "Took" : "took"} ${count === 1 ? "an action" : `${formatNumber(count)} actions`}`,
		usedExecutor: (count: number, place: "first" | "later") =>
			`${place === "first" ? "Used" : "used"} Executor${count === 1 ? "" : ` ${formatNumber(count)} times`}`,
		agent: "Agent",
		wantsTo: "Needs your permission",
	},
	"zh-Hant": {
		tickConfigure: "設定",
		tickReport: "回報自身限制",
		agentKind: "Orbit ACP",
		makeIntro: "在此 Mac 執行，保留原生權限。",
		needs: (command: string) => `會使用所選機器上的 \`${command}\` 指令，以及它現有的登入。`,
		adding: (name: string) => `正在向 ${name} 取得模型清單，第一次可能需要一兩分鐘。`,
		addedAlready: (name: string) =>
			`${name} 已經加過了，在任何對話的模型選單都能選它。只有想用不同模式時，才需要再加一個。`,
		readyToUse: (name: string) => `${name} 已可使用。開始新對話、選擇資料夾，再從輸入框下方的模型選單挑它的模型。`,
		startChat: "開始新對話",
		models: "模型",
		mode: "模式",
		running: (title: string) => title,
		step: "已處理",
		used: (count: number, _place: "first" | "later") => `已執行 ${formatNumber(count)} 個動作`,
		usedExecutor: (count: number, _place: "first" | "later") => `已使用 Executor ${formatNumber(count)} 次`,
		agent: "Agent",
		wantsTo: "需要您的同意",
	},
});
