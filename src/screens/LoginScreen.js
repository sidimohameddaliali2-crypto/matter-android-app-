import React, { useState } from 'react';
import { View, Text, TextInput, TouchableOpacity, KeyboardAvoidingView, Platform, Alert } from 'react-native';
import { LinearGradient } from 'expo-linear-gradient';
import { useAuth } from '../contexts/AuthContext';
import MatterLogo from '../components/MatterLogo';
import { colors } from '../theme/matterTheme';
import { IS_STAGING_BUILD, BUILD_LABEL } from '../services/buildEnvironment';

const LoginScreen = () => {
  const [email, setEmail] = useState('');
  const [password, setPassword] = useState('');
  const [loading, setLoading] = useState(false);
  const { login } = useAuth();

  const handleLogin = async () => {
    if (!email || !password) {
      Alert.alert('Error', 'Please enter both email and password');
      return;
    }

    setLoading(true);
    try {
      await login(email.trim(), password);
    } catch (error) {
      Alert.alert(
        'Login Failed',
        error.response?.data?.message || error.message || 'Unable to sign in. Please try again.'
      );
    } finally {
      setLoading(false);
    }
  };

  return (
    <KeyboardAvoidingView behavior={Platform.OS === 'ios' ? 'padding' : 'height'} className="flex-1">
      <LinearGradient
        colors={[colors.bg, colors.bgAlt]}
        className="flex-1 justify-center px-8"
      >
        <View className="items-center mb-9">
          <MatterLogo size={46} />
          <Text className="mt-2 text-sm text-matterMuted tracking-[2px] uppercase">Driver Portal</Text>
          {IS_STAGING_BUILD && <>
            <Text style={{ color: '#d6ff5b', marginTop: 12, fontWeight: '700' }}>STAGING TEST BUILD</Text>
            <Text style={{ color: '#a8ccf5', marginTop: 4, fontSize: 11 }}>{BUILD_LABEL}</Text>
            <Text style={{ color: '#a8ccf5', marginTop: 4, fontSize: 11 }}>staging.matterapp.online</Text>
          </>}
        </View>

        <View className="w-full">
          <Text className="text-xs uppercase tracking-[1px] text-matterMuted mb-1.5">Email</Text>
          <TextInput
            className="bg-matterBgAlt border border-matterBorder rounded-2xl px-4 h-14 text-base text-matterText mb-3"
            placeholder="driver@matter.com"
            value={email}
            onChangeText={setEmail}
            keyboardType="email-address"
            autoCapitalize="none"
            placeholderTextColor="rgba(168,204,245,0.55)"
          />

          <Text className="text-xs uppercase tracking-[1px] text-matterMuted mb-1.5 mt-1">Password</Text>
          <TextInput
            className="bg-matterBgAlt border border-matterBorder rounded-2xl px-4 h-14 text-base text-matterText"
            placeholder="••••••••"
            value={password}
            onChangeText={setPassword}
            secureTextEntry
            placeholderTextColor="rgba(168,204,245,0.55)"
          />

          <TouchableOpacity
            className={`rounded-full h-14 items-center justify-center mt-7 ${loading ? 'bg-matterLime/50' : 'bg-matterLime'}`}
            onPress={handleLogin}
            disabled={loading}
          >
            <Text className="text-matterBgAlt text-lg font-bold">
              {loading ? 'Signing in...' : 'Sign in'}
            </Text>
          </TouchableOpacity>
        </View>
      </LinearGradient>
    </KeyboardAvoidingView>
  );
};
export default LoginScreen;
