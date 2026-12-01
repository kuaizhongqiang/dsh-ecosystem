/**
 * Package entry for `@kuaizhongqiang/dsh-weixin` (bundle Host row).
 *
 * Cordis loads `exports["."]` and calls `apply(ctx, config)`; the implementation
 * lives in `src/index.mjs` so the sibling modules keep their own layout.
 */

export {
  Config,
  WeixinHost,
  apply,
  createWeixinHost,
  inject,
  name,
  version,
} from './src/index.mjs'
