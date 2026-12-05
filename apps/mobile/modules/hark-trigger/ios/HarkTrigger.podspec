Pod::Spec.new do |s|
  s.name           = 'HarkTrigger'
  s.version        = '0.1.0'
  s.summary        = 'Hands a tap on the Hark widget to the app.'
  s.description    = 'Receives the start-call request the widget\'s App Intent posts inside the app process.'
  s.license        = 'MIT'
  s.author         = 'Hark'
  s.homepage       = 'https://github.com/rdewolff/hark'
  s.platforms      = { :ios => '16.4' }
  s.source         = { git: '' }
  s.static_framework = true

  s.dependency 'ExpoModulesCore'

  s.pod_target_xcconfig = { 'DEFINES_MODULE' => 'YES' }
  s.source_files = '**/*.swift'
end
