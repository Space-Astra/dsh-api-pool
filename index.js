import { normalizeConfig } from './src/config.js';
import { ApiPoolService } from './src/runtime.js';
import { createGatewayServer } from './src/server.js';
import { registerAdminRoutes } from './src/admin.js';

export const name = 'dsh-api-pool';
// Wait for the credential store before activation. Reading `ctx.get(...)`
// alone is not enough at cold boot: the provider may still be inactive, and a
// `ctx.credentials` property fallback would throw Cordis' "without inject"
// access error instead of letting the plugin wait for its dependency.
export const inject = ['credentials'];

/**
 * Host entry for the API container pool. The dedicated gateway listener owns
 * container ingress; DSH's own web server only carries the same-origin admin
 * API used by the Plugins page tab.
 */
export async function apply(ctx, rawConfig) {
  const config = normalizeConfig(rawConfig);
  const logger = ctx.logger || console;
  const credentials = typeof ctx.get === 'function' ? ctx.get('credentials') : ctx.credentials;
  const service = new ApiPoolService({ config, credentials, logger });
  await service.init();
  const gateway = createGatewayServer(service, config, logger);
  let gatewayError = null;
  try {
    await gateway.start();
  } catch (error) {
    // Keep the plugin (and therefore the management tab and DSH model
    // providers) alive when the local gateway port is occupied. The tab shows
    // the bind diagnostic, and DSH calls bypass the local HTTP listener.
    gatewayError = error instanceof Error ? error.message : String(error);
    logger?.warn?.(gatewayError);
    const failed = gateway.info();
    service.setGateway({ host: failed.host, port: failed.port, origin: failed.origin, listening: false, error: gatewayError });
  }
  const info = gateway.info();
  ctx.effect(() => () => {
    void gateway.stop().catch(() => {});
    service.dispose();
  }, 'api-pool lifecycle');
  if (gatewayError) logger?.warn?.('dsh-api-pool: local gateway is unavailable; DSH model providers stay active and the Plugins tab shows the bind error');
  else logger?.info?.(`dsh-api-pool v${service.version}: gateway listening at ${info.origin}`);

  ctx.inject(['llm'], (scope) => {
    scope.effect(() => {
      service.attachLlm(scope.llm);
      return () => service.detachLlm();
    }, 'api-pool llm adapter');
  });

  ctx.inject(['webServer'], (host) => {
    host.effect(() => registerAdminRoutes(host, service, logger));
  });
}
