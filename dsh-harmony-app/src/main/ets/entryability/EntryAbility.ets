import UIAbility from '@ohos.app.ability.UIAbility'
import AbilityConstant from '@ohos.app.ability.AbilityConstant'
import Want from '@ohos.app.ability.Want'
import window from '@ohos.window'
import hilog from '@ohos.hilog'

export default class EntryAbility extends UIAbility {
  onCreate(want: Want, launchParam: AbilityConstant.LaunchParam): void {
    hilog.info(0x0000, 'dshHarmony', 'EntryAbility onCreate')
  }

  onDestroy(): void {
    hilog.info(0x0000, 'dshHarmony', 'EntryAbility onDestroy')
  }

  onWindowStageCreate(windowStage: window.WindowStage): void {
    windowStage.loadContent('pages/Index', (err) => {
      if (err.code) {
        hilog.error(0x0000, 'dshHarmony', 'loadContent failed: %{public}d', err.code)
        return
      }
      hilog.info(0x0000, 'dshHarmony', 'loadContent succeeded')
    })
  }

  onWindowStageDestroy(): void {
    hilog.info(0x0000, 'dshHarmony', 'EntryAbility onWindowStageDestroy')
  }

  onForeground(): void {
    hilog.info(0x0000, 'dshHarmony', 'EntryAbility onForeground')
  }

  onBackground(): void {
    hilog.info(0x0000, 'dshHarmony', 'EntryAbility onBackground')
  }
}
