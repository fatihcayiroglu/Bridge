#!/usr/bin/env ruby
# Add a CI-only UI test bundle to the generated Capacitor project. No app
# entitlements, authentication, privacy settings or signing identity is changed.
require 'xcodeproj'
require 'pathname'

root = Pathname.new(__dir__).join('../..').realpath
project = Xcodeproj::Project.open(root.join('ios/App/App.xcodeproj'))
app = project.targets.find { |target| target.name == 'App' }
abort 'Expected generated App application target' unless app && app.product_type == 'com.apple.product-type.application'
name = 'BridgeDeepLinkUITests'
abort 'Refusing to overwrite an existing UI test target' if project.targets.any? { |target| target.name == name }

target = project.new_target(:ui_test_bundle, name, :ios, '15.0', nil, :swift)
source = project.main_group.new_file(root.join('e2e/ios/BridgeDeepLinkUITests.swift').to_s)
target.add_file_references([source])
target.add_dependency(app)
target.build_configurations.each do |configuration|
  configuration.build_settings.merge!(
    'PRODUCT_NAME' => '$(TARGET_NAME)',
    'PRODUCT_BUNDLE_IDENTIFIER' => 'com.bridge.app.uitests',
    'SWIFT_VERSION' => '5.0',
    'GENERATE_INFOPLIST_FILE' => 'YES',
    'TEST_TARGET_NAME' => app.name,
    'SUPPORTED_PLATFORMS' => 'iphonesimulator',
    'SDKROOT' => 'iphonesimulator',
    'FRAMEWORK_SEARCH_PATHS' => ['$(inherited)', '$(PLATFORM_DIR)/Developer/Library/Frameworks']
  )
end
project.root_object.attributes['TargetAttributes'] ||= {}
project.root_object.attributes['TargetAttributes'][target.uuid] = { 'TestTargetID' => app.uuid }
project.save
scheme = Xcodeproj::XCScheme.new
scheme.configure_with_targets(app, target, :launch_target => false)
scheme.save_as(project.path, name, true)
puts "Created #{name} with exactly one Swift UI test source"
