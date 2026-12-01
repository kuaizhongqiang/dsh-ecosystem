@echo off
rem Windows shim for the connector CLI; the Host spawns this file directly.
node "%~dp0weixin-cli.mjs" %*
