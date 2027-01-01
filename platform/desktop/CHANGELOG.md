# Changelog

## [0.5.16](https://github.com/archestra-ai/archestra/compare/archestra-desktop-v0.5.15...archestra-desktop-v0.5.16) (2026-12-31)


### Features

* **security:** use post-quantum ML-KEM for chat key escrow and outbound TLS ([#11582](https://github.com/archestra-ai/archestra/issues/11582)) ([2c43f44](https://github.com/archestra-ai/archestra/commit/2c43f44841d508f3b9a69f7406d824062cb26543))


### Bug Fixes

* **connect:** start Codex without the MCP gateway and drop the Windows DEP0190 warning ([#13134](https://github.com/archestra-ai/archestra/issues/13134)) ([187d001](https://github.com/archestra-ai/archestra/commit/187d00180e7b9f49dbf44a803528715a818881c5))
* **desktop:** sign out and leave no program files in archestra uninstall ([#13017](https://github.com/archestra-ai/archestra/issues/13017)) ([e84270c](https://github.com/archestra-ai/archestra/commit/e84270c2a6042607eb7de24469c2746982a726d1))


### Dependencies

* bump getrandom from 0.3.4 to 0.4.3 in /platform/archestra-rs ([#12991](https://github.com/archestra-ai/archestra/issues/12991)) ([4dbc92d](https://github.com/archestra-ai/archestra/commit/4dbc92df703087b696a87f8768bd62ee8034ec8a))

## [0.5.15](https://github.com/archestra-ai/archestra/compare/archestra-desktop-v0.5.14...archestra-desktop-v0.5.15) (2026-12-24)


### Features

* **connect:** connect Antigravity with the archestra program on macOS, Linux and Windows ([#12935](https://github.com/archestra-ai/archestra/issues/12935)) ([9cf03ad](https://github.com/archestra-ai/archestra/commit/9cf03ad25e9ccce403d382663fa878b6106a11b4))
* **nocturne:** decide on idle rule text and attach tested guardrails rules to handoffs ([#12896](https://github.com/archestra-ai/archestra/issues/12896)) ([86f05f3](https://github.com/archestra-ai/archestra/commit/86f05f384bcd9f2078233bf2e2ed6a9560e373dc))


### Bug Fixes

* **connect:** set an app up again when its setup ended with a deleted provider key ([#12932](https://github.com/archestra-ai/archestra/issues/12932)) ([ec7efbe](https://github.com/archestra-ai/archestra/commit/ec7efbe0ee6d4a85e7d12adb23bb84d9bc0b39e1))
* **connect:** stop showing an app as connected when its setup no longer works ([#12946](https://github.com/archestra-ai/archestra/issues/12946)) ([32653c8](https://github.com/archestra-ai/archestra/commit/32653c8643ee89b367498bd12f7f04b388de826a))
* **desktop:** a settings file deleted during a connect does not come back ([#12852](https://github.com/archestra-ai/archestra/issues/12852)) ([8bad722](https://github.com/archestra-ai/archestra/commit/8bad7221b4eab6626047c4bfcea8bbbe9782fd31))
* **desktop:** a settings file deleted during the settle stays deleted ([#12851](https://github.com/archestra-ai/archestra/issues/12851)) ([02e5103](https://github.com/archestra-ai/archestra/commit/02e51035c3b2911e52983c71a1ed4650ec88c759))
* **desktop:** make one macOS Keychain call at a time ([#12883](https://github.com/archestra-ai/archestra/issues/12883)) ([df25834](https://github.com/archestra-ai/archestra/commit/df2583465f8909643bd8d9c36835617d44c5cca7))

## [0.5.14](https://github.com/archestra-ai/archestra/compare/archestra-desktop-v0.5.13...archestra-desktop-v0.5.14) (2026-12-23)


### Features

* **desktop:** connect Claude Desktop and ChatGPT on their own when they are new ([#12848](https://github.com/archestra-ai/archestra/issues/12848)) ([570e923](https://github.com/archestra-ai/archestra/commit/570e923c70de9a83838cbbc6e84347cc414136f1))


### Bug Fixes

* **desktop:** show Codex and ChatGPT as connected through one setup ([#12846](https://github.com/archestra-ai/archestra/issues/12846)) ([7799331](https://github.com/archestra-ai/archestra/commit/779933195a62fed4b0f333b312907ca47297bbb1))

## [0.5.13](https://github.com/archestra-ai/archestra/compare/archestra-desktop-v0.5.12...archestra-desktop-v0.5.13) (2026-12-22)


### Features

* **desktop:** connect Claude Desktop with archestra connect and the tray icon ([#12807](https://github.com/archestra-ai/archestra/issues/12807)) ([05cf259](https://github.com/archestra-ai/archestra/commit/05cf259de40a867e532837aa81a5c8fca4dc1da6))
* **desktop:** connect the ChatGPT desktop app with archestra connect and the tray icon ([#12793](https://github.com/archestra-ai/archestra/issues/12793)) ([d788ef1](https://github.com/archestra-ai/archestra/commit/d788ef17c515f6ce3fed3392dcecdaeff4d2e706))
* **desktop:** the agent is the one process that asks Archestra, with a local API ([#12766](https://github.com/archestra-ai/archestra/issues/12766)) ([92d0d3d](https://github.com/archestra-ai/archestra/commit/92d0d3d25623e50a688d6da34f97ccc7d8565403))
* **desktop:** the agent starts at login and no longer depends on the MCP bridge ([#12765](https://github.com/archestra-ai/archestra/issues/12765)) ([6f8e314](https://github.com/archestra-ai/archestra/commit/6f8e31446219f6c298f39fae0b9f60b40c8743f1))
* **my-ai:** hide built-in skills, split skills from MCP servers and drop the server status ([#12789](https://github.com/archestra-ai/archestra/issues/12789)) ([cfcb3f9](https://github.com/archestra-ai/archestra/commit/cfcb3f96548cb21ca0965663efce6cd70a04cdbe))


### Bug Fixes

* **desktop:** git hands a setup's marketplace credential to no credential helper ([#12763](https://github.com/archestra-ai/archestra/issues/12763)) ([2a250fe](https://github.com/archestra-ai/archestra/commit/2a250fefdff13fbfb29716168df9f83eda6e7375))
* **desktop:** keep the tray menu open at a click on a host on macOS and Windows ([#12805](https://github.com/archestra-ai/archestra/issues/12805)) ([184369d](https://github.com/archestra-ai/archestra/commit/184369d5dc99cdd7bedb56e93f002ed20a48545c))
* **desktop:** list only installed clients that the host is known to offer in the tray ([#12785](https://github.com/archestra-ai/archestra/issues/12785)) ([974a475](https://github.com/archestra-ai/archestra/commit/974a475a7732927d12d2d3e0852781ac9506d307))
* **desktop:** stop counts from widening the tray menu ([#12810](https://github.com/archestra-ai/archestra/issues/12810)) ([df40db3](https://github.com/archestra-ai/archestra/commit/df40db374dd59c9004a2f7c5db634665e6140cd1))

## [0.5.12](https://github.com/archestra-ai/archestra/compare/archestra-desktop-v0.5.11...archestra-desktop-v0.5.12) (2026-12-21)


### Features

* **my-ai:** show the MCP servers and skills of local coding agents ([#12778](https://github.com/archestra-ai/archestra/issues/12778)) ([6515318](https://github.com/archestra-ai/archestra/commit/6515318935299d375fa02b4bc19518dbda792e2a))
* **nocturne:** run the local Curator as Claude Code on a Claude subscription ([#12768](https://github.com/archestra-ai/archestra/issues/12768)) ([3aafb96](https://github.com/archestra-ai/archestra/commit/3aafb968fb26224f4b830d388b820ac2ef208b42))


### Bug Fixes

* **desktop:** remove the redundant session upload line from the top of the tray menu ([#12770](https://github.com/archestra-ai/archestra/issues/12770)) ([5330b08](https://github.com/archestra-ai/archestra/commit/5330b0824d164777ef084ee5c28d474bfe85606e))

## [0.5.11](https://github.com/archestra-ai/archestra/compare/archestra-desktop-v0.5.10...archestra-desktop-v0.5.11) (2026-12-21)


### Performance Improvements

* **nocturne:** stream gzipped transcripts in Rust to parse large sessions without OOM ([#12753](https://github.com/archestra-ai/archestra/issues/12753)) ([b4f6dad](https://github.com/archestra-ai/archestra/commit/b4f6dad70ec2b7421a29426574f8f43d926810b2))

## [0.5.10](https://github.com/archestra-ai/archestra/compare/archestra-desktop-v0.5.9...archestra-desktop-v0.5.10) (2026-12-21)


### Features

* **desktop:** unsigned macOS dev builds keep a one-hour sign-in in a file, never the Keychain ([#12735](https://github.com/archestra-ai/archestra/issues/12735)) ([4e4e177](https://github.com/archestra-ai/archestra/commit/4e4e17784762a1bffd2fa2ec121e1122534fa0a3))
* **dreamer:** review-driven curator fixes and System-1 triage and scoring ([#12726](https://github.com/archestra-ai/archestra/issues/12726)) ([4395468](https://github.com/archestra-ai/archestra/commit/439546846d3063a29fd7808be345e247f35e1e6a))


### Bug Fixes

* **desktop:** a smaller tray status dot, one size on the icon and every menu line ([#12737](https://github.com/archestra-ai/archestra/issues/12737)) ([cf54c00](https://github.com/archestra-ai/archestra/commit/cf54c00b8e0cac8a1e211db0aa58a172a2b58ae5))
* **desktop:** show a connect on the tray icon and host, and list only installed clients ([#12728](https://github.com/archestra-ai/archestra/issues/12728)) ([22994ce](https://github.com/archestra-ai/archestra/commit/22994ced24fb31f7b4ca6403f094088dba4c6355))

## [0.5.9](https://github.com/archestra-ai/archestra/compare/archestra-desktop-v0.5.8...archestra-desktop-v0.5.9) (2026-12-20)


### Features

* **rooms:** turn rooms on everywhere, without ARCHESTRA_ROOMS_ENABLED ([#12727](https://github.com/archestra-ai/archestra/issues/12727)) ([9e935e5](https://github.com/archestra-ai/archestra/commit/9e935e5567f18ad21d465b216c8dd65dc3954f08))
* **sign-in:** sign the archestra program in with no codes, with one login per computer ([#12670](https://github.com/archestra-ai/archestra/issues/12670)) ([bafda01](https://github.com/archestra-ai/archestra/commit/bafda018db95fa0b1cfaa54d1c1f700defb9b3ea))


### Bug Fixes

* **desktop:** keep tray icons and status dots visible on macOS 27 ([#12682](https://github.com/archestra-ai/archestra/issues/12682)) ([92afd0d](https://github.com/archestra-ai/archestra/commit/92afd0d7ab0fa3b436ef69eeae75a13c0bf4c2f0))
* **desktop:** respect system default terminal across macOS, Linux, and Windows ([#12680](https://github.com/archestra-ai/archestra/issues/12680)) ([321e5ad](https://github.com/archestra-ai/archestra/commit/321e5add563e81703bd953f36cbf25011fff5459))

## [0.5.8](https://github.com/archestra-ai/archestra/compare/archestra-desktop-v0.5.7...archestra-desktop-v0.5.8) (2026-12-19)


### Features

* **local:** Connect page and the app's sidebar in the local app ([#12672](https://github.com/archestra-ai/archestra/issues/12672)) ([191ed0f](https://github.com/archestra-ai/archestra/commit/191ed0f6aeb92d23560ab1eaa675b4ba88033fb0))


### Bug Fixes

* **desktop:** use the macOS Keychain only in team-signed builds ([#12595](https://github.com/archestra-ai/archestra/issues/12595)) ([c4ce62a](https://github.com/archestra-ai/archestra/commit/c4ce62a8ab28b58abf0a401577a58bc6206baf1a))

## [0.5.7](https://github.com/archestra-ai/archestra/compare/archestra-desktop-v0.5.6...archestra-desktop-v0.5.7) (2026-12-19)


### Features

* **desktop:** name the local app line Open Archestra and put it at the top of the tray menu ([#12651](https://github.com/archestra-ai/archestra/issues/12651)) ([7ee97c7](https://github.com/archestra-ai/archestra/commit/7ee97c73d611c86e88f2c4f02ba7c22d141d13f2))

## [0.5.6](https://github.com/archestra-ai/archestra/compare/archestra-desktop-v0.5.5...archestra-desktop-v0.5.6) (2026-12-19)


### Features

* **desktop:** polish the tray login flow and keep one credential in the system store ([#12587](https://github.com/archestra-ai/archestra/issues/12587)) ([93a97f9](https://github.com/archestra-ai/archestra/commit/93a97f9d5a3161201d5f53891dcfb4793aa19f8f))
* **desktop:** run Nocturne locally inside the archestra app ([#12616](https://github.com/archestra-ai/archestra/issues/12616)) ([0cfeab0](https://github.com/archestra-ai/archestra/commit/0cfeab005fa4687ddcb1dd793e4345cdff861cdc))
* **desktop:** show local MCP servers in the tray and link the bridge with the sign-in ([#12586](https://github.com/archestra-ai/archestra/issues/12586)) ([ecee5c1](https://github.com/archestra-ai/archestra/commit/ecee5c17892c8b2f7030b232eabc0bf1d162fe1d))
* **desktop:** show when each host was last used and revoke its sign-in in the hosts window ([#12589](https://github.com/archestra-ai/archestra/issues/12589)) ([1303c39](https://github.com/archestra-ai/archestra/commit/1303c395189880be860788be7b1d44d7a3468b80))
* **dreamer:** keep Mine to your own proposals, and list and apply team ones in the CLI ([#12569](https://github.com/archestra-ai/archestra/issues/12569)) ([0b17932](https://github.com/archestra-ai/archestra/commit/0b1793201ab0be59b577ef73ed1246b0639786c6))


### Bug Fixes

* **desktop:** apply a Dreamer rule when its file or replaced text is not there ([#12557](https://github.com/archestra-ai/archestra/issues/12557)) ([c660c98](https://github.com/archestra-ai/archestra/commit/c660c98428046521d54002be038f9a47f2be3095))
* **desktop:** turn off every part an earlier setup left behind ([#12553](https://github.com/archestra-ai/archestra/issues/12553)) ([ef4aebc](https://github.com/archestra-ai/archestra/commit/ef4aebc475a8817db045c25830591531255f6b3b))

## [0.5.5](https://github.com/archestra-ai/archestra/compare/archestra-desktop-v0.5.4...archestra-desktop-v0.5.5) (2026-12-18)


### Features

* **desktop:** release the desktop app through its own release-please track ([#12531](https://github.com/archestra-ai/archestra/issues/12531)) ([50e5dcc](https://github.com/archestra-ai/archestra/commit/50e5dcc2aa6f138566836f43531b88aa16e1c3db))


### Bug Fixes

* **desktop:** a clean first desktop release PR, and keep a settings value written while the sessions settle ([#12545](https://github.com/archestra-ai/archestra/issues/12545)) ([14144a4](https://github.com/archestra-ai/archestra/commit/14144a4513ce060fc9268372b6686b18134f37d5))
* **desktop:** a settings file deleted after the run is not made again ([#12560](https://github.com/archestra-ai/archestra/issues/12560)) ([af44de1](https://github.com/archestra-ai/archestra/commit/af44de1763ac3b7f6b243f721a248dcfedcee6b4))
* **desktop:** make Desktop Checks pass on Windows and macOS ([#12534](https://github.com/archestra-ai/archestra/issues/12534)) ([1597590](https://github.com/archestra-ai/archestra/commit/1597590d37ff5ebf6d86233c2781bfd7074c8966))
