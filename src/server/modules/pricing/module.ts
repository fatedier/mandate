import type { MandateModule } from "../module.js";
import { mountPricingRoutes } from "./pricing-routes.js";

export { priceMatchDto } from "./pricing-routes.js";

/** What Settings shows about prices: per connection and model, a catalog
 *  search for Price as, and the data's date. Asking for any of it downloads
 *  the price data when it is missing. */
export const pricingModule: MandateModule = {
  id: "pricing",
  mountRoutes: (app, { deps }) => mountPricingRoutes(app, deps)
};
