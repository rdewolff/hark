Pod::Spec.new do |s|
  s.name           = 'HarkWatchRelay'
  s.version        = '0.1.0'
  s.summary        = 'Relays Hark on the Apple Watch to the gateway.'
  s.description    = 'Answers the watch app over WatchConnectivity with the iPhone app\'s pairing, without JavaScript.'
  s.license        = 'MIT'
  s.author         = 'Hark'
  s.homepage       = 'https://github.com/rdewolff/hark'
  s.platforms      = { :ios => '16.4' }
  s.source         = { git: '' }
  s.static_framework = true

  s.dependency 'ExpoModulesCore'
  s.frameworks = 'WatchConnectivity'

  s.pod_target_xcconfig = { 'DEFINES_MODULE' => 'YES' }
  s.source_files = '**/*.swift'
end
