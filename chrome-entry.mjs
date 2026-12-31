import * as __orig from "./opencode.mjs";
import { wrapPluginModule } from "./wrap-chrome-oauth.mjs";
const __wrapped = wrapPluginModule(__orig, { namespace: "workbuddy" });
export const WorkBuddyAIAuthPlugin = __wrapped["WorkBuddyAIAuthPlugin"];
export const WorkBuddyAuthPlugin = __wrapped["WorkBuddyAuthPlugin"];
