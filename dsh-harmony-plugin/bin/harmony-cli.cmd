@echo off
rem harmony-cli shim for Windows: npm/launcher spawn a .cmd, not a .mjs.
node "%~dp0harmony-cli.mjs" %*
