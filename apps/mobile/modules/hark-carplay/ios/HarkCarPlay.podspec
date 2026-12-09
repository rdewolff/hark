Pod::Spec.new do |s|
  s.name           = 'HarkCarPlay'
  s.version        = '0.1.0'
  s.summary        = 'Hark on the CarPlay screen.'
  s.description    = 'The CarPlay scene, its templates, and the React Native root it shares with the phone.'
  s.license        = 'MIT'
  s.author         = 'Hark'
  s.homepage       = 'https://github.com/rdewolff/hark'
  s.platforms      = { :ios => '16.4' }
  s.source         = { git: '' }
  s.static_framework = true

  s.dependency 'ExpoModulesCore'
  s.dependency 'Expo'
  s.frameworks = 'CarPlay'

  # HARK_CARPLAY_TEST_HOOKS=1 at prebuild compiles the simulator test hooks in (TestHooks.swift).
  # Builds made without it, every shipped one, contain none of that code.
  conditions = ENV['HARK_CARPLAY_TEST_HOOKS'] == '1' ? '$(inherited) HARK_CARPLAY_TEST_HOOKS' : '$(inherited)'
  s.pod_target_xcconfig = {
    'DEFINES_MODULE' => 'YES',
    'SWIFT_ACTIVE_COMPILATION_CONDITIONS' => conditions,
  }
  s.source_files = '**/*.swift'
end
