import React, { createContext, useContext, useState, useEffect, useCallback, useRef } from 'react';
import { RATING_KEYWORDS } from '../utils/reviewGenerator';
import { INDUSTRY_TEMPLATES } from '../config/industryTemplates';
import { getHotelConfig } from '../config/hotelConfig';
import { AuditLogger } from '../utils/auditLogger';
import { verifyPasswordApi, changePasswordApi, logoutApi } from '../services/authService';
import { apiClient } from '../services/apiClient';

const FeedbackContext = createContext();

function parseJwtPayload(token) {
  if (!token) return null;
  try {
    const parts = token.split('.');
    if (parts.length !== 3) return null;
    let base64 = parts[1].replace(/-/g, '+').replace(/_/g, '/');
    while (base64.length % 4) {
      base64 += '=';
    }
    return JSON.parse(atob(base64));
  } catch (e) {
    return null;
  }
}

function purgeTokenIfMismatch(hotelSlug) {
  if (typeof window === 'undefined' || !hotelSlug) return;
  const token = localStorage.getItem('jj_access_token');
  if (!token) return;

  const payload = parseJwtPayload(token);
  if (!payload) {
    console.log(`[purgeTokenIfMismatch] Removing non-JWT token for "${hotelSlug}"`);
    localStorage.removeItem('jj_access_token');
    return;
  }

  const tokenHotel = (payload.hotelSlug || payload.hotelId || '').toLowerCase();
  if (payload.role === 'SUPER_ADMIN' || tokenHotel === 'system') {
    return;
  }
  if (tokenHotel && tokenHotel !== String(hotelSlug).toLowerCase()) {
    console.log(`[purgeTokenIfMismatch] Removing mismatched token for "${hotelSlug}" (token hotel: "${tokenHotel}")`);
    localStorage.removeItem('jj_access_token');
  }
}

export function FeedbackProvider({ children, hotelSlug }) {
  purgeTokenIfMismatch(hotelSlug);

  const [feedbacks, setFeedbacks] = useState([]);
  const [settings, setSettings] = useState(() => getHotelConfig(hotelSlug) || {});
  const [keywords, setKeywords] = useState(RATING_KEYWORDS);
  const [registeredHotels, setRegisteredHotels] = useState([]);
  const [loading, setLoading] = useState(true);
  const [hotelNotFound, setHotelNotFound] = useState(false);

  const [activeTab, setActiveTab] = useState('guest'); // 'guest' | 'dashboard'
  const [managerAlertToast, setManagerAlertToast] = useState(null);

  const [isManagerAuthenticated, setIsManagerAuthenticated] = useState(false);
  const [currentUser, setCurrentUser] = useState(null);
  const [isPinModalOpen, setIsPinModalOpen] = useState(false);

  const userRole = currentUser?.role || (isManagerAuthenticated ? 'manager' : 'guest');
  const isManager = Boolean(isManagerAuthenticated && ['manager', 'owner', 'SUPER_ADMIN'].includes(userRole));
  const canManageProperties = Boolean(isManager && activeTab === 'dashboard');
  const canOnboardHotel = Boolean(isManager && activeTab === 'dashboard');

  const auditLogger = new AuditLogger(hotelSlug);

  const fetchHotelsList = useCallback(async () => {
    // Security: Only authenticated managers are authorized to fetch the private property directory
    if (!isManagerAuthenticated) {
      setRegisteredHotels([]);
      return;
    }
    try {
      const res = await apiClient(`/api/hotels?_t=${Date.now()}`);
      if (res && res.success && Array.isArray(res.hotels)) {
        const serverHotels = res.hotels.map(h => ({
          hotelSlug: h.hotelSlug || h.hotelId,
          name: h.name || h.hotelName || h.hotelSlug
        }));
        setRegisteredHotels(serverHotels);
      } else {
        setRegisteredHotels([]);
      }
    } catch (e) {
      setRegisteredHotels([]);
    }
  }, [isManagerAuthenticated]);

  const fetchData = useCallback(async () => {
    if (!hotelSlug) return;
    setLoading(true);
    setHotelNotFound(false);

    // Immediate state purge to prevent cross-tenant leakage during hotel switching
    setFeedbacks([]);
    setSettings(getHotelConfig(hotelSlug) || {});
    setKeywords(RATING_KEYWORDS);

    try {
      // Note: Guests must NEVER fetch the private property directory.
      // fetchHotelsList() is intentionally excluded here to prevent property leakage.

      const t = Date.now();
      const [settingsRes, keywordsRes, feedbackRes] = await Promise.all([
        apiClient(`/api/settings?hotelSlug=${encodeURIComponent(hotelSlug)}&_t=${t}`),
        apiClient(`/api/keywords?hotelSlug=${encodeURIComponent(hotelSlug)}&_t=${t}`),
        apiClient(`/api/feedback?hotelSlug=${encodeURIComponent(hotelSlug)}&_t=${t}`),
      ]);

      if (settingsRes && settingsRes.success && settingsRes.settings) {
        setSettings(settingsRes.settings);
      } else {
        setHotelNotFound(true);
      }

      if (keywordsRes && keywordsRes.success && keywordsRes.keywords) {
        setKeywords(keywordsRes.keywords);
      }

      if (feedbackRes && feedbackRes.success && Array.isArray(feedbackRes.feedbacks)) {
        setFeedbacks(feedbackRes.feedbacks);
      }
    } catch (err) {
      console.warn('[FeedbackContext] Error loading initial data from server:', err);
    } finally {
      setLoading(false);
    }
  }, [hotelSlug, fetchHotelsList]);

  const prevHotelSlugRef = useRef(hotelSlug);

  useEffect(() => {
    if (prevHotelSlugRef.current !== hotelSlug) {
      prevHotelSlugRef.current = hotelSlug;
      setIsManagerAuthenticated(false);
      if (typeof window !== 'undefined') {
        localStorage.removeItem('jj_access_token');
      }
      logoutApi();
      if (activeTab === 'dashboard') {
        setIsPinModalOpen(true);
      }
    }
  }, [hotelSlug, activeTab]);

  useEffect(() => {
    if (!hotelSlug) return;

    apiClient('/api/auth/me').then((res) => {
      if (
        res &&
        res.success &&
        res.authenticated &&
        res.user &&
        (res.user.hotelSlug === hotelSlug || res.user.hotelId === hotelSlug || res.user.role === 'SUPER_ADMIN')
      ) {
        setIsManagerAuthenticated(true);
        setCurrentUser(res.user);
      } else {
        setIsManagerAuthenticated(false);
        setCurrentUser(null);
        setRegisteredHotels([]);
        if (typeof window !== 'undefined') {
          localStorage.removeItem('jj_access_token');
        }
        logoutApi().catch(() => {});
      }
    });

    fetchData();

    // Native Server-Sent Events (SSE) Real-Time Connection
    let eventSource = null;
    try {
      const sseUrl = `/api/events/stream?hotelSlug=${encodeURIComponent(hotelSlug)}`;
      eventSource = new EventSource(sseUrl, { withCredentials: true });

      eventSource.onmessage = (e) => {
        try {
          const eventData = JSON.parse(e.data);
          if (eventData.type !== 'CONNECTED') {
            fetchData();
          }
        } catch (err) {}
      };
    } catch (e) {}

    // BroadcastChannel listener for instant cross-tab sync
    let bc = null;
    if (typeof window !== 'undefined' && 'BroadcastChannel' in window) {
      try {
        bc = new BroadcastChannel('jj_system_sync');
        bc.onmessage = (event) => {
          if (event.data && (event.data.hotelSlug === hotelSlug || !event.data.hotelSlug)) {
            fetchData();
          }
        };
      } catch (e) {}
    }

    return () => {
      if (eventSource) {
        eventSource.close();
      }
      if (bc) bc.close();
    };
  }, [hotelSlug, fetchData]);

  // Synchronize hotel list strictly when manager is authenticated in dashboard mode
  useEffect(() => {
    if (isManagerAuthenticated && activeTab === 'dashboard') {
      fetchHotelsList();
    } else {
      setRegisteredHotels([]);
    }
  }, [isManagerAuthenticated, activeTab, fetchHotelsList]);

  const switchTab = (tab) => {
    if (tab === 'dashboard' && !isManagerAuthenticated) {
      setIsPinModalOpen(true);
    } else {
      setActiveTab(tab);
    }
  };

  const verifyPin = async (inputPin) => {
    try {
      const result = await verifyPasswordApi(hotelSlug, inputPin);
      if (result.success) {
        setIsManagerAuthenticated(true);
        if (result.user) {
          setCurrentUser(result.user);
        }
        setIsPinModalOpen(false);
        setActiveTab('dashboard');
        auditLogger.logEvent('MANAGER_LOGIN_SUCCESS');
        fetchData();
        fetchHotelsList();
        return { success: true };
      }

      auditLogger.logEvent('MANAGER_LOGIN_FAILED');
      return { success: false, error: result.error || 'Incorrect Security PIN / Password.' };
    } catch (err) {
      return { success: false, error: 'Network error verifying password.' };
    }
  };

  const changeManagerPassword = async (oldPassword, newPassword, isOtpReset = false) => {
    const result = await changePasswordApi(hotelSlug, oldPassword, newPassword, isOtpReset);
    if (result.success) {
      auditLogger.logEvent(isOtpReset ? 'MANAGER_PIN_RESET' : 'MANAGER_PASSWORD_CHANGED');
      return { success: true, message: result.message };
    }
    return { success: false, error: result.error || 'Failed to update password.' };
  };

  const authenticateAndOpenDashboard = () => {
    setIsManagerAuthenticated(true);
    setIsPinModalOpen(false);
    setActiveTab('dashboard');
    auditLogger.logEvent('MANAGER_LOGIN_SUCCESS');
    fetchData();
  };

  const resetPinAndAuthenticate = async (newPin) => {
    const result = await changePasswordApi(hotelSlug, '', newPin, true);
    if (result.success) {
      setIsManagerAuthenticated(true);
      setIsPinModalOpen(false);
      setActiveTab('dashboard');
      auditLogger.logEvent('MANAGER_PIN_RESET');
      fetchData();
      return { success: true };
    }
    return { success: false, error: result.error || 'Failed to reset password.' };
  };

  const lockDashboard = () => {
    if (typeof window !== 'undefined') {
      localStorage.removeItem('jj_access_token');
    }
    logoutApi();
    setIsManagerAuthenticated(false);
    setCurrentUser(null);
    setRegisteredHotels([]);
    setActiveTab('guest');
    auditLogger.logEvent('MANAGER_LOGOUT');
  };

  const checkIsDuplicate = (contactStr) => {
    if (!contactStr || !settings?.preventDuplicateReviews) return false;
    return feedbacks.some((fb) => fb.guestContact && fb.guestContact === contactStr);
  };

  const addFeedback = async (newFb) => {
    const submissionData = {
      hotelSlug,
      rating: newFb.rating,
      tags: newFb.tags || [],
      reviewText: newFb.reviewText || '',
      guestContact: newFb.guestContact || '',
      postedPublic: newFb.postedPublic || false,
    };

    const res = await apiClient('/api/feedback', {
      method: 'POST',
      body: JSON.stringify(submissionData),
    });

    if (res.isDuplicate) {
      auditLogger.logEvent('DUPLICATE_REVIEW_BLOCKED', { contact: newFb.guestContact });
      return {
        success: false,
        isDuplicate: true,
        error: 'DUPLICATE_REVIEW',
        message: res.message || `A review has already been submitted for Phone/Customer ID: ${newFb.guestContact}`,
      };
    }

    if (!res.success) {
      return { success: false, error: res.error || 'Failed to submit review.' };
    }

    const submission = res.submission;
    setFeedbacks((prev) => [submission, ...prev]);

    const isLowRating = submission.rating <= (settings?.alertThreshold || 3);
    if (isLowRating) {
      setManagerAlertToast({
        id: submission.id,
        rating: submission.rating,
        tags: submission.tags,
        timestamp: submission.timestamp,
        message: `🚨 Low Rating Alert! Guest submitted ${submission.rating}-Star Feedback.`,
      });
    }

    return { success: true, submission };
  };

  const addKeyword = async (type, tagData) => {
    const res = await apiClient('/api/keywords', {
      method: 'POST',
      body: JSON.stringify({ hotelSlug, type, ...tagData }),
    });

    if (res && res.success && res.keywords) {
      setKeywords(res.keywords);
      return { success: true, keyword: res.keyword };
    }

    return { success: false, error: res?.error || 'Failed to add keyword tag.' };
  };

  const updateKeyword = async (type, tagId, updatedFields) => {
    const res = await apiClient(`/api/keywords/${tagId}`, {
      method: 'PUT',
      body: JSON.stringify({ hotelSlug, type, ...updatedFields }),
    });

    if (res && res.success && res.keywords) {
      setKeywords(res.keywords);
      return { success: true };
    }

    return { success: false, error: res?.error || 'Failed to update keyword tag.' };
  };

  const deleteKeyword = async (type, tagId) => {
    const res = await apiClient(`/api/keywords/${tagId}?hotelSlug=${encodeURIComponent(hotelSlug)}&type=${type}`, {
      method: 'DELETE',
    });

    if (res && res.success && res.keywords) {
      setKeywords(res.keywords);
      return { success: true };
    }

    return { success: false, error: res?.error || 'Failed to delete keyword tag.' };
  };

  const reorderKeywords = async (type, newOrderedList) => {
    const res = await apiClient('/api/keywords/reorder', {
      method: 'POST',
      body: JSON.stringify({ hotelSlug, type, tagIds: newOrderedList.map((k) => k.id || k.tagId) }),
    });

    if (res && res.success && res.keywords) {
      setKeywords(res.keywords);
    }
  };

  const applyIndustryTemplate = async (templateKey) => {
    const template = INDUSTRY_TEMPLATES[templateKey];
    if (!template) return { success: false, error: 'Invalid template' };

    const posKeywords = (template.keywords || []).map((k, idx) => ({
      id: k.id,
      tagId: k.id,
      type: 'positive',
      label: k.label,
      category: k.category,
      snippet: k.snippet,
      snippets: k.snippets || [k.snippet || k.label],
      sortOrder: idx,
      isActive: true,
    }));

    const negKeywords = (template.negativeKeywords || []).map((k, idx) => ({
      id: k.id,
      tagId: k.id,
      type: 'negative',
      label: k.label,
      category: k.category,
      snippet: k.snippet,
      snippets: k.snippets || [k.snippet || k.label],
      sortOrder: idx,
      isActive: true,
    }));

    const newKeywordsList = [...posKeywords, ...negKeywords];

    const res = await apiClient('/api/keywords/template', {
      method: 'POST',
      body: JSON.stringify({ hotelSlug, templateKey, keywords: newKeywordsList }),
    });

    if (res && res.success && res.keywords) {
      setKeywords(res.keywords);
      return { success: true, count: res.count || newKeywordsList.length };
    }

    return { success: false, error: res?.error || 'Failed to apply keyword template.' };
  };

  const resolveAlert = async (id) => {
    if (!id || id === 'undefined') return { success: false, error: 'Invalid feedback ID' };
    const res = await apiClient(`/api/feedback/${encodeURIComponent(id)}/resolve?hotelSlug=${encodeURIComponent(hotelSlug)}`, { method: 'POST' });

    if (res && res.success) {
      setFeedbacks((prev) =>
        prev.map((item) =>
          item.id === id ? { ...item, managerResolved: true, status: 'Manager Resolved' } : item
        )
      );
    }
  };

  const dismissAlertToast = () => {
    setManagerAlertToast(null);
  };

  const updateSettings = async (newSettings) => {
    const res = await apiClient('/api/settings', {
      method: 'PUT',
      body: JSON.stringify({ hotelSlug, ...newSettings }),
    });

    if (res && res.success && res.settings) {
      setSettings(res.settings);
      if (typeof window !== 'undefined' && 'BroadcastChannel' in window) {
        try {
          const bc = new BroadcastChannel('jj_system_sync');
          bc.postMessage({ type: 'SETTINGS_UPDATED', hotelSlug, settings: res.settings });
          bc.close();
        } catch (e) {}
      }
      return { success: true, settings: res.settings };
    }

    return { success: false, error: res?.error || 'Failed to update settings in database.' };
  };

  const resetHotelData = async () => {
    const res = await apiClient('/api/settings/reset', {
      method: 'POST',
      body: JSON.stringify({ hotelSlug }),
    });

    if (res && res.success) {
      if (res.settings) setSettings(res.settings);
      if (res.keywords) setKeywords(res.keywords);
      setFeedbacks([]);
      setManagerAlertToast(null);
      fetchData();
      return { success: true, message: res.message };
    }

    return { success: false, error: res?.error || 'Failed to reset hotel data.' };
  };

  const registerHotel = (newHotel) => {
    if (!newHotel || (!newHotel.hotelSlug && !newHotel.slug)) return;
    const slug = newHotel.hotelSlug || newHotel.slug;
    const name = newHotel.name || newHotel.hotelName || slug;

    setRegisteredHotels((prev) => {
      const exists = prev.some(h => h.hotelSlug === slug);
      if (exists) return prev;
      return [...prev, { hotelSlug: slug, name }];
    });
  };

  const deleteHotel = async (hotelIdToDelete) => {
    if (!hotelIdToDelete) return { success: false, error: 'Hotel ID is required.' };

    const adminKey = localStorage.getItem('jj_super_admin_key') || '';
    const res = await apiClient(`/api/hotels/${encodeURIComponent(hotelIdToDelete)}`, {
      method: 'DELETE',
      headers: adminKey ? { 'X-Admin-Secret-Key': adminKey } : {},
      body: JSON.stringify({ secretKey: adminKey }),
    });

    if (res && res.success) {
      setRegisteredHotels((prev) => prev.filter(h => h.hotelSlug !== hotelIdToDelete && h.hotelId !== hotelIdToDelete));
      return { success: true, message: res.message };
    }

    return { success: false, error: res?.error || 'Failed to delete hotel.' };
  };

  return (
    <FeedbackContext.Provider
      value={{
        feedbacks,
        settings,
        keywords,
        registeredHotels,
        refreshHotels: fetchHotelsList,
        registerHotel,
        deleteHotel,
        loading,
        hotelNotFound,
        activeTab,
        setActiveTab: switchTab,
        managerAlertToast,
        dismissAlertToast,
        currentUser,
        userRole,
        isManager,
        canManageProperties,
        canOnboardHotel,
        isManagerAuthenticated,
        isPinModalOpen,
        setIsPinModalOpen,
        verifyPin,
        changeManagerPassword,
        resetPinAndAuthenticate,
        authenticateAndOpenDashboard,
        lockDashboard,
        checkIsDuplicate,
        addFeedback,
        addKeyword,
        updateKeyword,
        deleteKeyword,
        reorderKeywords,
        applyIndustryTemplate,
        resolveAlert,
        updateSettings,
        resetHotelData,
        resetToDemoData: resetHotelData,
        refreshData: fetchData,
      }}
    >
      {children}
    </FeedbackContext.Provider>
  );
}

export function useFeedback() {
  const context = useContext(FeedbackContext);
  if (!context) {
    return {
      feedbacks: [],
      settings: {},
      keywords: { positive: [], negative: [] },
      registeredHotels: [],
      refreshHotels: () => {},
      registerHotel: () => {},
      deleteHotel: async () => ({ success: false }),
      loading: false,
      hotelNotFound: false,
      activeTab: 'guest',
      setActiveTab: () => {},
      managerAlertToast: null,
      dismissAlertToast: () => {},
      currentUser: null,
      userRole: 'guest',
      isManager: false,
      canManageProperties: false,
      canOnboardHotel: false,
      isManagerAuthenticated: false,
      isPinModalOpen: false,
      setIsPinModalOpen: () => {},
      verifyPin: async () => ({ success: false }),
      changeManagerPassword: async () => ({ success: false }),
      resetPinAndAuthenticate: async () => ({ success: false }),
      authenticateAndOpenDashboard: () => {},
      lockDashboard: () => {},
      checkIsDuplicate: () => false,
      addFeedback: async () => ({ success: false }),
      addKeyword: async () => ({ success: false }),
      updateKeyword: async () => ({ success: false }),
      deleteKeyword: async () => ({ success: false }),
      reorderKeywords: async () => {},
      applyIndustryTemplate: async () => ({ success: false }),
      resolveAlert: async () => {},
      updateSettings: async () => ({ success: false }),
      resetToDemoData: async () => ({ success: false }),
      refreshData: () => {},
    };
  }
  return context;
}

