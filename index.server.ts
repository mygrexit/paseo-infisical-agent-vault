import type { PluginServerContext } from "@getpaseo/plugin/server";
import { createPlugin } from "./server/plugin";

export default function contribute(server: PluginServerContext) {
  return createPlugin(server);
}
