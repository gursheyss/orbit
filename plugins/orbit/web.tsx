import { defineFacet, Translations } from "@earendil-works/pi-roam/v1";
import { requestForm, SmartToyIcon, thingPage } from "@earendil-works/pi-roam/v1/web";
import { composerPart, toolCard } from "@earendil-works/pi-roam/v1/web/transcript";
import { messages } from "./i18n/messages.ts";
import { acpPlugin } from "./plugin.ts";
import { CodingAgentKind, PermissionRequest, EXECUTOR_TOOL, IMAGE_TOOL, STEP_TOOL } from "./provider/contract.ts";
import { AGENT_SETTINGS_READ, AgentMake, AgentSettings } from "./provider/ui/agent-settings.tsx";
import { ChatMode } from "./provider/ui/mode-picker.tsx";
import { PermissionForm } from "./provider/ui/permission-form.tsx";
import { executorCard, stepCard } from "./provider/ui/step-card.tsx";

export default defineFacet((_host, self) => {
	thingPage(self, CodingAgentKind, {
		title: messages.message("agentKind"),
		icon: SmartToyIcon,
		views: [],
		configuration: true,
		make: { component: AgentMake },
		settings: { component: AgentSettings, read: AGENT_SETTINGS_READ },
	});
	composerPart(self, { slot: "footer", part: acpPlugin.id("mode"), component: ChatMode });
	toolCard(self, STEP_TOOL, stepCard);
	toolCard(self, IMAGE_TOOL, { describe: stepCard.describe!, summary: stepCard.summary!, input: () => null });
	toolCard(self, EXECUTOR_TOOL, executorCard);
	requestForm(self, PermissionRequest, PermissionForm);

	self.contribute(Translations, messages.translations);
});
